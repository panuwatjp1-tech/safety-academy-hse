import {json} from '../_lib/db.js';
const CODE='SMART-PLAN', SESSION='1';
export async function onRequest({request,env}) {
 const method=request.method;
 if(method!=='GET'&&method!=='POST')return json({message:'Method not allowed'},405);
 try {
  const row=await env.DB.prepare("SELECT s.capacity, (SELECT COUNT(*) FROM registrations r WHERE r.course_code=s.course_code AND r.session_id=s.session_id AND r.seat_status='RESERVED') AS reserved FROM sessions s WHERE s.course_code=? AND s.session_id=?").bind(CODE,SESSION).first();
  const flag=await env.DB.prepare("SELECT value FROM settings WHERE key='SMART_PLAN_PUBLIC_REGISTRATION_OPEN'").first();
  const open=!!row&&flag?.value==='true',capacity=row?.capacity??10,remaining=Math.max(0,capacity-(row?.reserved??0));
  if(method==='GET')return json({open,capacity,remaining});
  if(!open)return json({message:'ยังไม่เปิดรับสมัคร'},409);
  if(request.headers.get('origin')!==new URL(request.url).origin)return json({message:'Invalid origin'},403);
  if(Number(request.headers.get('content-length')||0)>8192)return json({message:'ข้อมูลใหญ่เกินกำหนด'},413);
  const raw=await request.text();if(raw.length>8192)return json({message:'ข้อมูลใหญ่เกินกำหนด'},413);
  let data;try{data=JSON.parse(raw)}catch{return json({message:'ข้อมูลไม่ถูกต้อง'},400)}
  const name=String(data.name||'').trim(),email=String(data.email||'').trim().toLowerCase(),phone=String(data.phone||'').replace(/[\s()-]/g,'');
  if(name.length<2||name.length>120||email.length>180||!/^\S+@\S+\.\S+$/.test(email)||!/^\+?\d{9,15}$/.test(phone)||data.consent!=='on')return json({message:'กรุณาตรวจสอบข้อมูลและความยินยอม'},400);
  const id='SP-'+crypto.randomUUID().replace(/-/g,'').toUpperCase().slice(0,20),now=new Date().toISOString();
  const result=await env.DB.prepare("INSERT INTO registrations (registration_id,created_at,name,email,phone,course_code,session_id,status,seat_status,course_name,session_date) SELECT ?,?,?,?,?,s.course_code,s.session_id,'WAITING_PAYMENT','RESERVED',c.course_name,s.date_label FROM sessions s JOIN courses c ON c.course_code=s.course_code WHERE s.course_code=? AND s.session_id=? AND (SELECT value FROM settings WHERE key='SMART_PLAN_PUBLIC_REGISTRATION_OPEN')='true' AND (SELECT COUNT(*) FROM registrations r WHERE r.course_code=s.course_code AND r.session_id=s.session_id AND r.seat_status='RESERVED')<s.capacity AND NOT EXISTS (SELECT 1 FROM registrations r WHERE r.course_code=s.course_code AND r.session_id=s.session_id AND r.seat_status='RESERVED' AND (lower(r.email)=? OR r.phone=?))").bind(id,now,name,email,phone,CODE,SESSION,email,phone).run();
  if(result.meta.changes!==1)return json({message:'ที่นั่งเต็ม หรือมีใบสมัครจากข้อมูลนี้แล้ว'},409);
  return json({registrationId:id},201);
 }catch(e){return json({message:'ระบบขัดข้อง กรุณาลองใหม่'},500)}
}