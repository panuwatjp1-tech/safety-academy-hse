import {json,ApiError,audit} from '../_lib/db.js';
import {requireOwner} from '../_lib/smart-plan-owner.js';
const CODE='SMART-PLAN', SESSION='1', MAX=8*1024*1024;
const statuses=['WAITING_PAYMENT','PAYMENT_REVIEW','CONFIRMED','PAYMENT_REJECTED','EXPIRED','CANCELLED'];
const reply=(message,status=400)=>json({message},status);
const phone=v=>String(v||'').replace(/[\s()-]/g,'');
const email=v=>String(v||'').trim().toLowerCase();
const cutoff=()=>new Date(Date.now()-86400000).toISOString();
async function expire(env){await env.DB.prepare("UPDATE registrations SET status='EXPIRED',seat_status='RELEASED' WHERE course_code=? AND session_id=? AND status='WAITING_PAYMENT' AND created_at<?").bind(CODE,SESSION,cutoff()).run();}
async function config(env){const rows=(await env.DB.prepare("SELECT key,value FROM settings WHERE key IN ('SMART_PLAN_PUBLIC_REGISTRATION_OPEN','SMART_PLAN_BANK','SMART_PLAN_ACCOUNT_NAME','SMART_PLAN_ACCOUNT_NUMBER','SMART_PLAN_LINE_GROUP_URL','SMART_PLAN_LINE_GROUP_QR')").all()).results;return Object.fromEntries(rows.map(r=>[r.key,r.value]));}
async function identity(env,id,contact){id=String(id||'').trim();if(!/^SP-[A-F0-9]{20}$/.test(id)||!contact)return null;const r=await env.DB.prepare('SELECT * FROM registrations WHERE registration_id=? AND course_code=? AND session_id=?').bind(id,CODE,SESSION).first();return r&&((String(contact).includes('@')&&email(r.email)===email(contact))||(!String(contact).includes('@')&&phone(r.phone)===phone(contact)))?r:null;}
function groupInfo(c,status){if(!['PAYMENT_REVIEW','CONFIRMED'].includes(status)||!/^https:\/\/line\.me\/R\/ti\/g\/[A-Za-z0-9_-]+$/.test(c.SMART_PLAN_LINE_GROUP_URL||''))return {};const rows=String(c.SMART_PLAN_LINE_GROUP_QR||'').split(',');return {lineGroupUrl:c.SMART_PLAN_LINE_GROUP_URL,lineGroupQr:rows.length===37&&rows.every(x=>/^[0-9a-f]{1,10}$/.test(x))?rows:[]};}
async function paymentInfo(env,r){const c=await config(env);return {...groupInfo(c,r.status),registrationId:r.registration_id,status:r.status,fee:990,expiresAt:new Date(new Date(r.created_at).getTime()+86400000).toISOString(),bank:c.SMART_PLAN_BANK,accountName:c.SMART_PLAN_ACCOUNT_NAME,accountNumber:c.SMART_PLAN_ACCOUNT_NUMBER};}
async function readBody(req){if(Number(req.headers.get('content-length')||0)>8192)throw new ApiError('ข้อมูลใหญ่เกินกำหนด',413);const raw=await req.text();if(raw.length>8192)throw new ApiError('ข้อมูลใหญ่เกินกำหนด',413);try{return JSON.parse(raw)}catch{throw new ApiError('ข้อมูลไม่ถูกต้อง',400)}}
function validFile(bytes,type){return (type==='image/jpeg'&&bytes[0]===255&&bytes[1]===216&&bytes[2]===255)||(type==='image/png'&&[137,80,78,71,13,10,26,10].every((x,i)=>bytes[i]===x))||(type==='application/pdf'&&[37,80,68,70,45].every((x,i)=>bytes[i]===x));}
export async function onRequest({request,env}) {
 try{
 const u=new URL(request.url),method=request.method,action=u.searchParams.get('action')||'';
 if(!['GET','POST'].includes(method))return reply('Method not allowed',405);
 if(method==='POST'&&request.headers.get('origin')!==u.origin)return reply('Invalid origin',403);
 await expire(env);
 if(action==='admin-list'||action==='admin-slip'||action==='admin-review'||action==='admin-confirm-received'){
 await requireOwner(env,(request.headers.get('authorization')||'').replace(/^Bearer /,''));
 if(action==='admin-list'&&method==='GET'){
 const list=(await env.DB.prepare("SELECT registration_id,name,email,phone,status,seat_status,created_at,slip_file_id,note FROM registrations WHERE course_code=? AND session_id=? ORDER BY created_at DESC").bind(CODE,SESSION).all()).results;
 return json({registrations:list.map(r=>({...r,slip_file_id:!!r.slip_file_id})),capacity:10});
 }
 if(action==='admin-slip'&&method==='GET'){
 const r=await env.DB.prepare('SELECT slip_file_id FROM registrations WHERE registration_id=? AND course_code=? AND session_id=?').bind(u.searchParams.get('id'),CODE,SESSION).first();
 if(!r?.slip_file_id?.startsWith('smart-plan/'))return reply('ไม่พบสลิป',404);
 const f=await env.SMART_PLAN_SLIPS.get(r.slip_file_id);if(!f)return reply('ไม่พบสลิป',404);
 return new Response(f.body,{headers:{'content-type':f.httpMetadata?.contentType||'application/octet-stream','cache-control':'private, no-store','x-content-type-options':'nosniff','content-disposition':'inline'}});
 }
 if(action==='admin-confirm-received'&&method==='POST'){
 const d=await readBody(request),id=String(d.registrationId||''),note=String(d.note||'').trim().slice(0,800);
 if(d.confirmReceived!==true||d.amount!==990||!note)return reply('กรุณาตรวจสอบยอดเงิน 990 บาทและระบุหลักฐานการรับเงิน');
 const now=new Date().toISOString(),pid=crypto.randomUUID(),memo='ผู้จัดอบรมตรวจสอบยอดเงินเข้าด้วยตนเอง: '+note;
 const result=await env.DB.batch([
 env.DB.prepare("INSERT INTO payments(payment_id,registration_id,amount,required_amount,status,reviewed_at,reviewed_by,note) SELECT ?,registration_id,990,990,'CONFIRMED',?,'OWNER',? FROM registrations r WHERE registration_id=? AND course_code=? AND session_id=? AND status='WAITING_PAYMENT' AND seat_status='RESERVED' AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.registration_id=r.registration_id)").bind(pid,now,memo,id,CODE,SESSION),
 env.DB.prepare("UPDATE registrations SET status='CONFIRMED',seat_status='RESERVED',note=? WHERE registration_id=? AND course_code=? AND session_id=? AND status='WAITING_PAYMENT' AND EXISTS (SELECT 1 FROM payments p WHERE p.payment_id=? AND p.registration_id=registrations.registration_id AND p.status='CONFIRMED')").bind(memo,id,CODE,SESSION,pid)]);
 if(result[0].meta.changes!==1||result[1].meta.changes!==1)return reply('ไม่สามารถยืนยันรายการนี้ได้ กรุณาโหลดข้อมูลใหม่',409);
 await audit(env,'SMART_PLAN_OWNER_CONFIRMED_RECEIVED',id,'OWNER',SESSION,'CONFIRMED');return json({ok:true,status:'CONFIRMED',amount:990});
 }
 if(action==='admin-review'&&method==='POST'){
 const d=await readBody(request),id=String(d.registrationId||''),decision=String(d.decision||''),note=String(d.note||'').slice(0,1000);
 if(!['CONFIRMED','PAYMENT_REJECTED','CANCELLED'].includes(decision))return reply('สถานะไม่ถูกต้อง');
 const allowed=decision==='CANCELLED'?["WAITING_PAYMENT","PAYMENT_REVIEW"]:["PAYMENT_REVIEW"];
 const now=new Date().toISOString(),marks=allowed.map(()=>'?').join(',');
 const result=await env.DB.batch([
 env.DB.prepare("UPDATE registrations SET status=?,seat_status=?,note=? WHERE registration_id=? AND course_code=? AND session_id=? AND status IN ("+marks+")").bind(decision,decision==='CONFIRMED'?'RESERVED':'RELEASED',note,id,CODE,SESSION,...allowed),
 env.DB.prepare("UPDATE payments SET status=?,reviewed_at=?,reviewed_by='ADMIN',note=? WHERE registration_id=? AND status='PAYMENT_REVIEW' AND EXISTS (SELECT 1 FROM registrations WHERE registration_id=? AND course_code=? AND status=?)").bind(decision,now,note,id,id,CODE,decision)]);
 if(result[0].meta.changes!==1)return reply('สถานะเปลี่ยนไปแล้ว กรุณาโหลดใหม่',409);
 await audit(env,'SMART_PLAN_REVIEW',id,'ADMIN',SESSION,decision);return json({ok:true,status:decision});
 }
 return reply('Not found',404);
 }
 if(action==='lookup'&&method==='POST'){
 const d=await readBody(request),r=await identity(env,d.registrationId,d.contact);if(!r)return reply('ไม่พบใบสมัครหรือข้อมูลติดต่อไม่ตรงกัน',404);
 return json(await paymentInfo(env,r));
 }
 if(action==='slip'&&method==='POST'){
 if(!env.SMART_PLAN_SLIPS)return reply('ระบบจัดเก็บสลิปยังไม่พร้อม',503);
 if(Number(request.headers.get('content-length')||0)>MAX+65536)return reply('ไฟล์ต้องไม่เกิน 8 MB',413);
 const form=await request.formData(),r=await identity(env,form.get('registrationId'),form.get('contact'));if(!r)return reply('ไม่พบใบสมัคร',404);
 if(r.status!=='WAITING_PAYMENT')return reply('สถานะนี้ไม่สามารถแนบสลิปได้',409);
 const file=form.get('slip');if(!file||typeof file.arrayBuffer!=='function'||file.size<8||file.size>MAX)return reply('ไฟล์ต้องเป็น JPG, PNG หรือ PDF ขนาดไม่เกิน 8 MB');
 const bytes=new Uint8Array(await file.arrayBuffer());if(!validFile(bytes,file.type))return reply('ประเภทไฟล์ไม่ถูกต้อง');
 const key='smart-plan/'+r.registration_id+'/'+crypto.randomUUID(),pid=crypto.randomUUID();
 await env.SMART_PLAN_SLIPS.put(key,bytes,{httpMetadata:{contentType:file.type}});
 let result;try{result=await env.DB.batch([
 env.DB.prepare("UPDATE registrations SET status='PAYMENT_REVIEW',slip_file_id=? WHERE registration_id=? AND course_code=? AND status='WAITING_PAYMENT' AND created_at>=?").bind(key,r.registration_id,CODE,cutoff()),
 env.DB.prepare("INSERT INTO payments(payment_id,registration_id,amount,required_amount,status,slip_file_id) SELECT ?,registration_id,990,990,'PAYMENT_REVIEW',? FROM registrations WHERE registration_id=? AND course_code=? AND slip_file_id=? AND status='PAYMENT_REVIEW'").bind(pid,key,r.registration_id,CODE,key)]);
 }catch(e){await env.SMART_PLAN_SLIPS.delete(key);throw e}
 if(result[0].meta.changes!==1){await env.SMART_PLAN_SLIPS.delete(key);return reply('ไม่สามารถแนบสลิปได้ สถานะใบสมัครเปลี่ยนแล้ว',409)}
 await audit(env,'SMART_PLAN_SLIP_UPLOADED',r.registration_id,'PUBLIC',SESSION,'PAYMENT_REVIEW');
 return json({registrationId:r.registration_id,status:'PAYMENT_REVIEW',...groupInfo(await config(env),'PAYMENT_REVIEW')});
 }
 if(action)return reply('Not found',404);
 const row=await env.DB.prepare("SELECT s.capacity,(SELECT COUNT(*) FROM registrations r WHERE r.course_code=s.course_code AND r.session_id=s.session_id AND r.seat_status='RESERVED') AS reserved FROM sessions s WHERE s.course_code=? AND s.session_id=?").bind(CODE,SESSION).first();
 const cfg=await config(env),open=!!row&&cfg.SMART_PLAN_PUBLIC_REGISTRATION_OPEN==='true'&&!!cfg.SMART_PLAN_ACCOUNT_NUMBER&&!!env.SMART_PLAN_SLIPS,capacity=row?.capacity??10,remaining=Math.max(0,capacity-(row?.reserved??0));
 if(method==='GET')return json({open,capacity,remaining});
 if(!open)return reply('ยังไม่เปิดรับสมัคร',409);
 const data=await readBody(request),name=String(data.name||'').trim(),em=email(data.email),ph=phone(data.phone);
 if(name.length<2||name.length>120||em.length>180||!/^\S+@\S+\.\S+$/.test(em)||!/^\+?\d{9,15}$/.test(ph)||data.consent!=='on')return reply('กรุณาตรวจสอบข้อมูลและความยินยอม');
 const id='SP-'+crypto.randomUUID().replace(/-/g,'').toUpperCase().slice(0,20),now=new Date().toISOString();
 const result=await env.DB.prepare("INSERT INTO registrations (registration_id,created_at,name,email,phone,course_code,session_id,status,seat_status,course_name,session_date) SELECT ?,?,?,?,?,s.course_code,s.session_id,'WAITING_PAYMENT','RESERVED',c.course_name,s.date_label FROM sessions s JOIN courses c ON c.course_code=s.course_code WHERE s.course_code=? AND s.session_id=? AND (SELECT value FROM settings WHERE key='SMART_PLAN_PUBLIC_REGISTRATION_OPEN')='true' AND (SELECT COUNT(*) FROM registrations r WHERE r.course_code=s.course_code AND r.session_id=s.session_id AND r.seat_status='RESERVED')<s.capacity AND NOT EXISTS (SELECT 1 FROM registrations r WHERE r.course_code=s.course_code AND r.session_id=s.session_id AND r.seat_status='RESERVED' AND (lower(r.email)=? OR r.phone=?))").bind(id,now,name,em,ph,CODE,SESSION,em,ph).run();
 if(result.meta.changes!==1)return reply('ที่นั่งเต็ม หรือมีใบสมัครจากข้อมูลนี้แล้ว',409);
 await audit(env,'SMART_PLAN_REGISTER',id,'PUBLIC',SESSION,'WAITING_PAYMENT');
 return json(await paymentInfo(env,{registration_id:id,status:'WAITING_PAYMENT',created_at:now}),201);
 }catch(e){if(e instanceof ApiError)return reply(e.message,e.status);return reply('ระบบขัดข้อง กรุณาลองใหม่',500)}
}