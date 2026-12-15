import type { Execute } from './client.js';
import type { HttpMethod } from '../ports/http.js';

// Only reviewed operations can be submitted. The API remains authoritative for access.
export interface Action {
  group: string;
  label: string;
  method: HttpMethod;
  path: string;
  fields: string;
  role?: string;
}
const actions: Action[] = [];
function group(group: string, role?: string) {
  return (label: string, method: HttpMethod, path: string, fields = '') => {
    actions.push({ group, label, method, path: '/v1/' + path, fields, ...(role ? { role } : {}) });
  };
}
const study = group('الدراسات|Studies');
study('إنشاء دراسة|Create study','POST','studies','name visibility=private,unlisted,public description? variant?');
study('تعديل الدراسة|Edit study','PATCH','studies/:id','name? description? visibility?=private,unlisted,public');
study('إضافة فصل|Add chapter','POST','studies/:id/chapters','name startingFen?');
study('تسمية فصل|Rename chapter','PATCH','studies/:id/chapters/:chapterId','name');
study('ترتيب الفصول|Reorder chapters','PUT','studies/:id/chapters/reorder','chapterIds');
study('إضافة نقلة|Add move','POST','studies/:id/chapters/:chapterId/nodes','san parentId? comment? nags?');
study('تعديل التعليق|Edit annotation','PATCH','studies/:id/nodes/:nodeId','comment? nags?');
study('استيراد PGN|Import PGN','POST','studies/:id/import','pgn');
study('تنزيل PGN|Download PGN','GET','studies/:id/export.pgn','chapterId?');
study('إضافة مشارك|Add collaborator','POST','studies/:id/collaborators','playerId role=viewer,contributor');
study('صلاحيات مشارك|Change collaborator role','PATCH','studies/:id/collaborators/:playerId','role=viewer,contributor');
study('إزالة مشارك|Remove collaborator','DELETE','studies/:id/collaborators/:playerId');
study('نقل ملكية الدراسة|Transfer study','POST','studies/:id/transfer-ownership','newOwnerId');
study('حذف نقلة|Delete move','DELETE','studies/:id/nodes/:nodeId');
study('حذف فصل|Delete chapter','DELETE','studies/:id/chapters/:chapterId');
study('حذف الدراسة|Delete study','DELETE','studies/:id');
const course = group('تأليف الدورات|Course editor');
course('إنشاء مسودة|Create draft','POST','courses','title slug difficulty=beginner,intermediate,advanced description?');
course('تفاصيل الدورة|Course details','GET','courses/:id');
course('تعديل الدورة|Edit course','PATCH','courses/:id','title? slug? difficulty?=beginner,intermediate,advanced description?');
course('إضافة درس|Add lesson','POST','courses/:id/lessons','title');
course('تعديل درس|Edit lesson','PATCH','lessons/:id','title');
course('ترتيب الدروس|Reorder lessons','POST','courses/:id/lessons/reorder','lessonIds');
const stepFields = 'prose? fen? expectedSan? hint? question? options? correctIndex?';
course('إضافة خطوة|Add step','POST','lessons/:id/steps','kind=text,move,quiz '+stepFields);
course('معاينة خطوة|View step','GET','steps/:id');
course('تعديل خطوة|Edit step','PATCH','steps/:id',stepFields);
course('ترتيب الخطوات|Reorder steps','POST','lessons/:id/steps/reorder','stepIds');
course('نشر الدورة|Publish course','POST','courses/:id/publish');
course('إلغاء النشر|Unpublish course','POST','courses/:id/unpublish');
course('حذف خطوة|Delete step','DELETE','steps/:id');
course('حذف درس|Delete lesson','DELETE','lessons/:id');
course('حذف دورة|Delete course','DELETE','courses/:id');
const team = group('الفرق والمنتدى|Teams & forum');
team('إنشاء فريق|Create team','POST','teams','name slug visibility=private,public description?');
team('تعديل الفريق|Edit team','PATCH','teams/:id','name? description? visibility?=private,public');
team('طلب الانضمام|Request membership','POST','teams/:id/join-requests');
team('طلباتي|My requests','GET','me/join-requests');
team('سحب الطلب|Cancel request','DELETE','teams/:id/join-requests/:reqId');
team('دور العضو|Member role','PATCH','teams/:id/members/:playerId','role=member,admin');
team('نقل ملكية الفريق|Transfer team','POST','teams/:id/transfer-ownership','newOwnerId');
team('إدارة الموضوع|Manage thread','PATCH','teams/:id/forum/threads/:threadId','title? locked?=true,false pinned?=true,false');
team('تعديل المنشور|Edit post','PATCH','forum/posts/:postId','body');
team('حذف المنشور|Delete post','DELETE','forum/posts/:postId');
team('حذف الموضوع|Delete thread','DELETE','teams/:id/forum/threads/:threadId');
const account = group('الحساب والرسائل|Account & messages');
account('تفاصيل مباراة|Game details','GET','games/:id');
const partner = group('شريك التدريب|Study partner');
partner('بدء جلسة|Start session','POST','study-partner/sessions','initialFen');
partner('متابعة جلسة|Resume session','GET','study-partner/sessions/:id');
partner('تحليل نقلة|Analyze move','POST','study-partner/sessions/:id/turns','move expectedVersion');
partner('إنهاء الجلسة|End session','POST','study-partner/sessions/:id/end','expectedVersion');
partner('حذف الجلسة|Delete session','DELETE','study-partner/sessions/:id');
account('الإنجازات المتاحة|All achievements','GET','achievements');
account('الرسائل غير المقروءة|Unread count','GET','messages/unread-count');
account('تعديل رسالة|Edit message','PATCH','messages/messages/:id','body');
account('حذف رسالة|Delete message','DELETE','messages/messages/:id');
account('إرسال رابط التحقق|Send verification link','POST','auth/email/verification/request');
account('إبلاغ عن لاعب|Report player','POST','reports','subjectId reason=cheating,harassment,spam,other gameId? detail?');
const entry = group('البطولات|Tournaments');
entry('التسجيل|Register','POST','tournaments/:id/participants');
entry('الانسحاب|Withdraw','DELETE','tournaments/:id/participants/:playerId');
const director = group('تنظيم البطولات|Tournament director','tournament_director');
director('بطولة جديدة|New tournament','POST','tournaments','name format=swiss,round_robin,arena variant minutes increment rounds? durationMinutes?');
director('إضافة لاعب|Register player','POST','tournaments/:id/participants','playerId');
director('بدء البطولة|Start','POST','tournaments/:id/start');
director('نتيجة الجولة|Round result','POST','tournaments/:id/rounds/:roundIndex/results','pairingIndex result=white_win,black_win,draw');
director('نتيجة المباراة|Game result','POST','tournaments/:id/games/:gameId/result','result=white_win,black_win,draw');
const mod = group('الإشراف|Moderation','moderator');
mod('البلاغات|Reports','GET','moderation/player-reports','status=open,reviewing,resolved,dismissed subjectId? after?');
mod('تفاصيل البلاغ|Report details','GET','moderation/player-reports/:id');
mod('معالجة بلاغ|Process report','POST','moderation/player-reports/:id/transition','action=claim,resolve,dismiss expectedVersion note?');
for (const mode of ['anti-cheat','bot-detection']) {
  mod('تقييم اللاعب|Player assessment '+mode,'GET','moderation/'+mode+'/players/:playerId');
  mod('مباريات اللاعب|Player games '+mode,'GET','moderation/'+mode+'/players/:playerId/games');
  mod('تحليل المباراة|Analyze game '+mode,'POST','moderation/'+mode+'/games/:gameId/analyze',mode==='anti-cheat'?'depth?':'');
}
group('الإدارة|Administration','admin')('منح دور|Grant role','POST','users/:userId/roles','role=coach,tournament_director,moderator,admin');
export const playerActions: readonly Action[] = actions;
export function submitAction(execute: Execute, action: Action, values: Record<string,string>, signal: AbortSignal) {
  if (!playerActions.includes(action)) throw new Error('Unknown action');
  const path = action.path.replace(/:(\w+)/g, (_,key:string) => {
    const value = values[key] ?? '';
    if (!/^[a-zA-Z0-9_-]+$/.test(value)) throw new Error('Invalid ID');
    return encodeURIComponent(value);
  });
  const body: Record<string,unknown> = {};
  const query: Record<string,string> = {};
  for (const field of action.fields.split(' ').filter(Boolean)) {
    const key = field.split(/[?=]/)[0]!;
    const value = values[key]?.trim();
    if (!value) continue;
    if (action.method === 'GET') query[key] = value;
    else if (key.endsWith('Ids') || key === 'options' || key === 'nags') {
      const parts = value.split(/[,،\n]/).map(v=>v.trim()).filter(Boolean);
      body[key] = key === 'nags' ? parts.map(Number) : parts;
    } else if (['locked','pinned'].includes(key)) body[key] = value === 'true';
    else if (['correctIndex','rounds','pairingIndex','depth','expectedVersion'].includes(key)) body[key] = Number(value);
    else body[key] = value;
  }
  if (path === '/v1/study-partner/sessions') body.variant = 'standard';
  if (path === '/v1/tournaments') {
    body.timeControl = {kind: Number(values.increment) ? 'increment' : 'sudden_death', initialMs:Number(values.minutes)*60000, incrementMs:Number(values.increment)*1000,delayMs:0};
    if (values.durationMinutes) body.durationMs = Number(values.durationMinutes)*60000;
    delete body.minutes; delete body.increment; delete body.durationMinutes;
  }
  return execute<unknown>({method:action.method,path,auth:true,signal,query,
    ...(path.endsWith('/turns') ? {headers:{'Idempotency-Key':crypto.randomUUID()},idempotent:true} : {}),
    ...(action.method==='DELETE' ? {idempotent:false} : {}),
    ...(path.endsWith('.pgn') ? {text:{mediaType:'application/x-chess-pgn'}} : {}),
    ...(Object.keys(body).length || path.endsWith('/analyze') && path.includes('anti-cheat') ? {body} : {})});
}
