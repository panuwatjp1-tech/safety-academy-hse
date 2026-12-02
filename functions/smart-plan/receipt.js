import {json,identifyLearner,ApiError,audit} from '../_lib/db.js';
import {requireOwner} from '../_lib/smart-plan-owner.js';
const CODE='SMART-PLAN',SESSION='1',ATTACHMENT_SETTING='SMART_PLAN_RECEIPT_ID_COPY',ATTACHMENT_PREFIX='smart-plan/private/receipt-id-copy/',ATTACHMENT_MAX=8*1024*1024;
const err=(message,status=400)=>json({message},status);
const clean=(v,n)=>String(v??'').trim().slice(0,n);
const formatNo=r=>'SP-'+r.issued_year+'-'+String(r.seq).padStart(6,'0');
function doc(r){const {attachmentKey,...snapshot}=JSON.parse(r.snapshot);return {receiptNo:formatNo(r),issuedAt:r.issued_at,sentAt:r.sent_at,amount:r.amount,...snapshot};}
const savedSignature=async env=>{const r=await env.DB.prepare("SELECT value FROM settings WHERE key='SMART_PLAN_RECEIPT_SIGNATURE'").first();const v=String(r?.value||'');return /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(v)&&v.length<=120000?v:'';};
async function attachmentConfig(env){const row=await env.DB.prepare("SELECT value FROM settings WHERE key=?").bind(ATTACHMENT_SETTING).first();const key=String(row?.value||'');return /^smart-plan\/private\/receipt-id-copy\/[a-f0-9]{64}\.pdf$/.test(key)?key:'';}
async function attachmentObject(env,key){return key&&env.SMART_PLAN_SLIPS?await env.SMART_PLAN_SLIPS.get(key):null;}
const getReceipt=(env,id)=>env.DB.prepare('SELECT * FROM smart_plan_receipts WHERE registration_id=?').bind(id).first();
const getReg=(env,id)=>env.DB.prepare('SELECT registration_id,name,status,course_name,session_date FROM registrations WHERE registration_id=? AND course_code=? AND session_id=?').bind(id,CODE,SESSION).first();
const getAmount=async(env,id)=>Number((await env.DB.prepare("SELECT COALESCE(SUM(amount),0) AS amount FROM payments WHERE registration_id=? AND status='CONFIRMED'").bind(id).first())?.amount||0);
const tax=v=>String(v||'').replace(/[\s-]/g,'');
function validTax(v){return /^\d{13}$/.test(v)&&((11-[...v.slice(0,12)].reduce((s,x,i)=>s+Number(x)*(13-i),0)%11)%10)===Number(v[12]);}
export async function onRequest({request,env}){
try{
const u=new URL(request.url),action=u.searchParams.get('action')||'',method=request.method;
if(!['GET','POST'].includes(method))return err('Method not allowed',405);
if(method==='POST'&&request.headers.get('origin')!==u.origin)return err('Invalid origin',403);
if(['attachment-meta','attachment','attachment-upload'].includes(action)){
 await requireOwner(env,(request.headers.get('authorization')||'').replace(/^Bearer /,''));
 if(!env.SMART_PLAN_SLIPS)return err('พื้นที่เอกสารส่วนตัวยังไม่พร้อม',503);
 if(action==='attachment-upload'&&method==='POST'){
  if(!/^application\/pdf(?:;|$)/i.test(request.headers.get('content-type')||''))return err('กรุณาเลือกไฟล์ PDF');
  if(Number(request.headers.get('content-length')||0)>ATTACHMENT_MAX)return err('ไฟล์ต้องไม่เกิน 8 MB',413);
  const bytes=new Uint8Array(await request.arrayBuffer());
  if(bytes.length<8||bytes.length>ATTACHMENT_MAX||![37,80,68,70,45].every((v,i)=>bytes[i]===v))return err('ไฟล์ PDF ไม่ถูกต้องหรือใหญ่เกิน 8 MB');
  const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))).map(x=>x.toString(16).padStart(2,'0')).join('');
  const key=ATTACHMENT_PREFIX+hash+'.pdf';
  if(!await env.SMART_PLAN_SLIPS.head(key))await env.SMART_PLAN_SLIPS.put(key,bytes,{httpMetadata:{contentType:'application/pdf'}});
  await env.DB.prepare("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(ATTACHMENT_SETTING,key).run();
  await audit(env,'SMART_PLAN_RECEIPT_ATTACHMENT_SAVED','SMART-PLAN','OWNER',SESSION,'OWNER_ONLY');
  return json({ready:true,size:bytes.length});
 }
 if(action==='attachment-meta'&&method==='GET'){
  const key=await attachmentConfig(env);const f=key?await env.SMART_PLAN_SLIPS.head(key):null;
  return json({ready:!!f,size:f?.size||0});
 }
 if(action==='attachment'&&method==='GET'){
  let key=await attachmentConfig(env);const id=clean(u.searchParams.get('id'),80);
  if(id){const r=await getReceipt(env,id);if(!r)return err('ยังไม่ได้ออกใบเสร็จ',404);try{const snap=JSON.parse(r.snapshot);if(/^smart-plan\/private\/receipt-id-copy\/[a-f0-9]{64}\.pdf$/.test(snap.attachmentKey||''))key=snap.attachmentKey;}catch{}}
  const f=await attachmentObject(env,key);if(!f)return err('ยังไม่ได้จัดเก็บสำเนาบัตรฉบับขีดคาด',404);
  return new Response(f.body,{headers:{'content-type':'application/pdf','cache-control':'private, no-store','x-content-type-options':'nosniff','content-disposition':'inline; filename="receipt-id-copy.pdf"'}});
 }
 return err('Not found',404);
}
if(Number(request.headers.get('content-length')||0)>180000)return err('ข้อมูลใหญ่เกินกำหนด',413);
let d={};if(method==='POST'){const raw=await request.text();if(raw.length>180000)return err('ข้อมูลใหญ่เกินกำหนด',413);try{d=JSON.parse(raw)}catch{return err('ข้อมูลไม่ถูกต้อง')}}
if(action==='status'&&method==='POST'){
const reg=await identifyLearner(env,d.registrationId,d.contact);
if(reg.course_code!==CODE||String(reg.session_id)!==SESSION)return err('ไม่พบใบสมัคร',404);
const receipt=await getReceipt(env,reg.registration_id);
return json({status:receipt?(receipt.sent_at?'SENT':'ISSUED'):(reg.status==='CONFIRMED'?'READY':'WAITING'),receiptNo:receipt?formatNo(receipt):null,sentAt:receipt?.sent_at||null});
}
await requireOwner(env,(request.headers.get('authorization')||'').replace(/^Bearer /,''));
if(action==='list'&&method==='GET'){
const rows=(await env.DB.prepare("SELECT r.registration_id,r.name,r.status,r.course_name,r.session_date,COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.registration_id=r.registration_id AND p.status='CONFIRMED'),0) AS amount,s.seq,s.issued_year,s.sent_at FROM registrations r LEFT JOIN smart_plan_receipts s ON s.registration_id=r.registration_id WHERE r.course_code=? AND r.session_id=? ORDER BY r.created_at DESC").bind(CODE,SESSION).all()).results;
let issuer=null;const profile=await env.DB.prepare("SELECT value FROM settings WHERE key='SMART_PLAN_RECEIPT_ISSUER'").first();if(profile?.value){try{const p=JSON.parse(profile.value);issuer={issuerName:clean(p.issuerName,120),issuerAddress:clean(p.issuerAddress,300),issuerTax:tax(p.issuerTax)};}catch{}}
if(!issuer){const previous=await env.DB.prepare("SELECT snapshot FROM smart_plan_receipts ORDER BY seq DESC LIMIT 1").first();if(previous){try{const p=JSON.parse(previous.snapshot);issuer={issuerName:clean(p.issuerName,120),issuerAddress:clean(p.issuerAddress,300),issuerTax:tax(p.issuerTax)};}catch{}}}
const account=await env.DB.prepare("SELECT value FROM settings WHERE key='SMART_PLAN_ACCOUNT_NAME'").first();
return json({rows:rows.map(r=>({...r,receiptNo:r.seq?formatNo(r):null})),issuer,defaultIssuerName:clean(account?.value,120),signature:await savedSignature(env)});
}
const id=clean(d.registrationId||u.searchParams.get('id'),80);
const reg=await getReg(env,id);if(!reg)return err('ไม่พบใบสมัคร',404);
if(action==='get'&&method==='GET'){const r=await getReceipt(env,id);return r?json(doc(r)):err('ยังไม่ได้ออกใบเสร็จ',404);}
if(action==='issue'&&method==='POST'){
const existing=await getReceipt(env,id);if(existing)return json(doc(existing));
const amount=await getAmount(env,id);if(reg.status!=='CONFIRMED'||!Number.isSafeInteger(amount)||amount<=0)return err('ต้องยืนยันการรับชำระเงินจริงก่อนออกใบเสร็จ',409);
const issuerName=clean(d.issuerName,120),issuerAddress=clean(d.issuerAddress,300),issuerTax=tax(d.issuerTax),payerName=clean(d.payerName,160),payerAddress=clean(d.payerAddress,300),payerTax=tax(d.payerTax),paidDate=clean(d.paidDate,10),method=clean(d.method,30),signature=(await savedSignature(env))||String(d.signature||'');
const now=new Date(),parts=new Intl.DateTimeFormat('en-US',{timeZone:'Asia/Bangkok',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(now),today=['year','month','day'].map(k=>parts.find(x=>x.type===k).value).join('-');
if(!issuerName||!issuerAddress||!validTax(issuerTax)||!payerName||(payerTax&&!validTax(payerTax))||!/^\d{4}-\d{2}-\d{2}$/.test(paidDate)||Number.isNaN(Date.parse(paidDate))||new Date(paidDate).toISOString().slice(0,10)!==paidDate||paidDate>today||!['โอนเงิน','เงินสด','พร้อมเพย์','เช็ค','อื่น ๆ'].includes(method)||!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(signature)||signature.length>120000||d.approve!==true)return err('กรอกข้อมูลให้ครบ ตรวจเลขภาษี วันที่รับเงิน และลงลายมือชื่อก่อนอนุมัติ');
const attachmentKey=await attachmentConfig(env);if(!attachmentKey||!env.SMART_PLAN_SLIPS||!await env.SMART_PLAN_SLIPS.head(attachmentKey))return err('กรุณาจัดเก็บสำเนาบัตรฉบับขีดคาดก่อนออกใบเสร็จ',409);
const snap=JSON.stringify({attachmentKey,issuerName,issuerAddress,issuerTax,payerName,payerAddress,payerTax,paidDate,method,signature,participant:reg.name,registrationId:id,courseName:reg.course_name||'AI SMART PLAN — แผนงานอัจฉริยะด้วย AI',sessionDate:reg.session_date||'12 ธันวาคม 2569'});
const year=Number(new Intl.DateTimeFormat('en-US',{timeZone:'Asia/Bangkok',year:'numeric'}).format(now))+543;
await env.DB.prepare("INSERT INTO smart_plan_receipts(registration_id,issued_at,issued_year,amount,snapshot) SELECT r.registration_id,?,?,?,? FROM registrations r WHERE r.registration_id=? AND r.course_code=? AND r.session_id=? AND r.status='CONFIRMED' AND (SELECT COALESCE(SUM(p.amount),0) FROM payments p WHERE p.registration_id=r.registration_id AND p.status='CONFIRMED')=? ON CONFLICT(registration_id) DO NOTHING").bind(now.toISOString(),year,amount,snap,id,CODE,SESSION,amount).run();
const created=await getReceipt(env,id);if(!created)return err('สถานะการชำระเงินเปลี่ยน กรุณาตรวจสอบใหม่',409);
await audit(env,'SMART_PLAN_RECEIPT_ISSUED',id,'ADMIN',SESSION,formatNo(created));return json(doc(created),201);
}
if(action==='sent'&&method==='POST'){
const r=await getReceipt(env,id);if(!r)return err('ยังไม่ได้ออกใบเสร็จ',409);
await env.DB.prepare('UPDATE smart_plan_receipts SET sent_at=COALESCE(sent_at,?) WHERE registration_id=?').bind(new Date().toISOString(),id).run();
await audit(env,'SMART_PLAN_RECEIPT_SENT',id,'ADMIN',SESSION,formatNo(r));return json(doc(await getReceipt(env,id)));
}
return err('Not found',404);
}catch(e){if(e instanceof ApiError)return err(e.message,e.status);return err('ระบบใบเสร็จขัดข้อง กรุณาลองใหม่',500);}
}