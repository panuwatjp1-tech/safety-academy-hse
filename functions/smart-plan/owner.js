import {json,ApiError} from '../_lib/db.js';
import {randomHex,hash,equal,derive,newOwnerSession,requireOwner} from '../_lib/smart-plan-owner.js';
const err=(message,status=400)=>json({message},status);
export async function onRequest({request,env}){try{
const u=new URL(request.url),action=u.searchParams.get('action')||'';
if(request.method!=='POST')return err('Method not allowed',405);
if(request.headers.get('origin')!==u.origin)return err('Invalid origin',403);
const raw=await request.text();if(raw.length>4096)return err('ข้อมูลใหญ่เกินกำหนด',413);let d;try{d=JSON.parse(raw)}catch{return err('ข้อมูลไม่ถูกต้อง')};if(!d||typeof d!=='object')return err('ข้อมูลไม่ถูกต้อง');
const bearer=(request.headers.get('authorization')||'').replace(/^Bearer /,'');
if(action==='logout'){if(/^[a-f0-9]{64}$/.test(bearer))await env.DB.prepare('DELETE FROM smart_plan_owner_sessions WHERE token_hash=?').bind(await hash(bearer)).run();return json({ok:true});}
const r=await env.DB.prepare('SELECT * FROM smart_plan_owner WHERE id=1').first();
const password=typeof d.password==='string'?d.password:'';
if(action==='setup'){
if(!r||r.password_hash)return err('ไม่สามารถใช้ลิงก์ตั้งรหัสนี้ได้',403);
if(typeof d.setupToken!=='string'||!/^[a-f0-9]{64}$/.test(d.setupToken)||!r.setup_hash||r.setup_expires<=Date.now()||!equal(await hash(d.setupToken),r.setup_hash))return err('ลิงก์ตั้งรหัสไม่ถูกต้องหรือหมดอายุ',403);
if(password.length<8||password.length>128)return err('รหัสผ่านต้องมี 8–128 ตัวอักษร');
if(password!==d.confirmPassword)return err('รหัสผ่านทั้งสองช่องไม่ตรงกัน');
const salt=randomHex(16),pwd=await derive(password,salt);
const out=await env.DB.prepare('UPDATE smart_plan_owner SET password_hash=?,salt=?,setup_hash=NULL,setup_expires=NULL,fail_count=0,blocked_until=0 WHERE id=1 AND password_hash IS NULL AND setup_hash=? AND setup_expires>?').bind(pwd,salt,r.setup_hash,Date.now()).run();
if(out.meta.changes!==1)return err('ลิงก์ตั้งรหัสถูกใช้แล้ว',409);
return json({token:await newOwnerSession(env)});
}
if(action==='login'){
if(!r?.password_hash)return err('ยังไม่ได้ตั้งรหัสผู้จัดอบรม กรุณาใช้ลิงก์ตั้งรหัสส่วนตัว',403);
if(r.blocked_until>Date.now())return err('ลองผิดหลายครั้ง กรุณาลองใหม่ในอีก 5 นาที',429);
if(password.length<8||password.length>128||!equal(await derive(password,r.salt),r.password_hash)){
await env.DB.prepare('UPDATE smart_plan_owner SET fail_count=fail_count+1,blocked_until=CASE WHEN fail_count+1>=5 THEN ? ELSE 0 END WHERE id=1').bind(Date.now()+300000).run();return err('รหัสผ่านไม่ถูกต้อง',401);}
await env.DB.prepare('UPDATE smart_plan_owner SET fail_count=0,blocked_until=0 WHERE id=1').run();return json({token:await newOwnerSession(env)});
}
if(action==='change'){
await requireOwner(env,bearer);
if(!r?.password_hash||typeof d.currentPassword!=='string'||d.currentPassword.length>128||!equal(await derive(d.currentPassword,r.salt),r.password_hash))return err('รหัสเดิมไม่ถูกต้อง',401);
if(password.length<8||password.length>128||password!==d.confirmPassword)return err('กรุณากรอกรหัสใหม่ 8–128 ตัวอักษรและยืนยันให้ตรงกัน');
const salt=randomHex(16),pwd=await derive(password,salt);
await env.DB.batch([env.DB.prepare('UPDATE smart_plan_owner SET password_hash=?,salt=?,fail_count=0,blocked_until=0 WHERE id=1').bind(pwd,salt),env.DB.prepare('DELETE FROM smart_plan_owner_sessions')]);return json({token:await newOwnerSession(env)});
}
return err('Not found',404);
}catch(e){if(e instanceof ApiError)return err(e.message,e.status);return err('ไม่สามารถดำเนินการได้ กรุณาลองใหม่',500);}}
