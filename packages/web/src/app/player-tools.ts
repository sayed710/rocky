import type { GambitClient } from '../api/client.js';
import { playerActions, type Action } from '../api/actions.js';

const arFields:Record<string,string> = {
  after:'مؤشر الصفحة التالية',
  initialFen:'الوضع الابتدائي FEN',currentFen:'الوضع الحالي FEN',version:'الإصدار',turnCount:'عدد النقلات',turns:'النقلات',
  id:'المعرّف',playerId:'معرّف اللاعب',subjectId:'معرّف اللاعب المبلّغ عنه',userId:'معرّف المستخدم',name:'الاسم',title:'العنوان',description:'الوصف',
  visibility:'الخصوصية',variant:'نوع الشطرنج',chapterId:'معرّف الفصل',chapterIds:'ترتيب معرّفات الفصول',lessonIds:'ترتيب معرّفات الدروس',
  stepIds:'ترتيب معرّفات الخطوات',role:'الدور',san:'النقلة بصيغة SAN',comment:'تعليق',parentId:'معرّف النقلة السابقة',nags:'رموز التقييم NAG',
  newOwnerId:'معرّف المالك الجديد',slug:'اسم الرابط بالإنجليزية',difficulty:'المستوى',kind:'نوع الخطوة',prose:'نص الشرح',hint:'تلميح',
  question:'السؤال',options:'الإجابات',correctIndex:'رقم الإجابة الصحيحة بدءًا من صفر',expectedSan:'النقلة الصحيحة SAN',startingFen:'الوضع الابتدائي FEN',
  locked:'إغلاق النقاش',pinned:'تثبيت',body:'النص',reason:'السبب',detail:'التفاصيل',gameId:'معرّف المباراة',format:'النظام',minutes:'الدقائق',increment:'الزيادة بالثواني',
  durationMinutes:'مدة البطولة بالدقائق',rounds:'الجولات',result:'النتيجة',threadId:'معرّف الموضوع',postId:'معرّف المنشور',nodeId:'معرّف النقلة',reqId:'معرّف الطلب',
  action:'الإجراء',status:'الحالة',note:'ملاحظة',depth:'العمق',pairingIndex:'رقم المواجهة',roundIndex:'رقم الجولة',expectedVersion:'الإصدار الحالي',
  private:'خاص',public:'عام',unlisted:'غير مدرج',beginner:'مبتدئ',intermediate:'متوسط',advanced:'متقدم',text:'شرح',move:'نقلة',quiz:'سؤال',
  viewer:'مشاهد',contributor:'مساهم',member:'عضو',admin:'مسؤول',true:'نعم',false:'لا',cheating:'غش',harassment:'مضايقة',spam:'رسائل مزعجة',other:'أخرى',
};
export function mountPlayerTools(doc:Document, api:GambitClient, locale:()=>string) {
  const open=doc.getElementById('player-tools');
  const modal=doc.getElementById('player-panel') as HTMLDialogElement|null;
  if(!open || !modal) return { dispose(){}, session(_id?:string){} };
  const t=(ar:string,en:string)=>locale()==='ar'?ar:en;
  const title=(s:string)=>s.split('|')[locale()==='ar'?0:1] ?? s;
  const el=<K extends keyof HTMLElementTagNameMap>(tag:K,text='')=>{
    const node=doc.createElement(tag); node.textContent=text; return node;
  };
  let user='',controller=new AbortController();
  const clear=()=>{controller.abort(); modal.replaceChildren();};
  const launch=async()=>{
    clear();
    controller=new AbortController();
    const signal=controller.signal;
    const head=el('div'),close=el('button',t('إغلاق','Close'));
    close.className='button'; close.onclick=()=>modal.close();
    head.append(el('h2',t('أدوات اللاعب','Player tools')),close);
    const group=el('select'),menu=el('select'),form=el('form'),result=el('section');
    group.setAttribute('aria-label',t('القسم','Category'));
    menu.setAttribute('aria-label',t('العملية','Action'));
    result.setAttribute('aria-live','polite');
    modal.append(head,group,menu,form,result);
    modal.showModal();
    const roles:string[]=await api.users.me().then(me=>[...me.roles]).catch(()=>[]);
    if(signal.aborted)return;
    const items=playerActions.filter(a=>!a.role||roles.includes(a.role)||(a.role==='moderator' && roles.includes('admin')));
    const option=(select:HTMLSelectElement,key:string,text:string)=>{
      const o=el('option',text);o.value=key;select.append(o);
    };
    const groups=[...new Set(items.map(a=>a.group))];
    groups.forEach(g=>option(group,g,title(g)));
    const parts=doc.location.pathname.split('/');
    const resource=parts[1]??'';
    const preferred=items.find(a=>a.path.startsWith('/v1/'+resource+'/'));
    if(resource && preferred)group.value=preferred.group;
    const known:Record<string,string>={};
    if(resource==='game' && parts[2])known.games=parts[2];
    if(parts[2] && ['studies','tournaments','teams','lessons','courses'].includes(resource))known[resource]=parts[2];
    const render=(action:Action)=>{
      form.replaceChildren();result.replaceChildren();
      const family=action.path.split('/')[2]!;
      const fields=[...Array.from(action.path.matchAll(/:(\w+)/g),m=>m[1]!), ...action.fields.split(' ').filter(Boolean)];
      const labels=(key:string)=>locale()==='ar' ? arFields[key]??key : key.replace(/[A-Z]/g,c=>' '+c.toLowerCase());
      for(const field of fields){
        const [raw,opts]=field.split('=');
        const key=raw!.replace('?','');
        const optional=raw!.endsWith('?');
        const caption=key==='move'?t('النقلة بصيغة UCI','Move in UCI'):labels(key);
        const label=el('label',caption+(optional?t(' (اختياري)',' (optional)'):''));
        const input=opts?el('select'):['description','body','comment','options','prose','pgn','detail','note'].includes(key)?el('textarea'):el('input');
        if(input instanceof HTMLSelectElement){
          if(optional)option(input,'','—');
          opts!.split(',').forEach(v=>option(input,v,labels(v)));
        }else if(input instanceof HTMLInputElement){
          if(['correctIndex','minutes','increment','rounds','durationMinutes','roundIndex','pairingIndex','depth','expectedVersion'].includes(key)){
            input.type='number';input.min='0';
          }
          if(key==='slug')input.placeholder='my-opening';
          if(key==='variant')input.value='standard';
          if(key==='initialFen')input.value='rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
          if(key==='move')input.placeholder='e2e4';
          if(key==='expectedVersion' && family==='study-partner')input.value=known.version??'';
          if(key==='id')input.value=known[family]??'';
          if(key==='playerId' && family==='tournaments' && action.method==='DELETE')input.value=user;
          if(key==='chapterId')input.value=known.chapters??'';
          if(key==='minutes')input.value='5';
          if(key==='increment')input.value='0';
        }
        if(key.endsWith('Ids')||key==='options'||key==='nags')label.append(el('small',t('افصل القيم بفاصلة','Comma separated')));
        input.name=key;input.required=!optional;input.dir='auto';
        label.append(input);form.append(label);
      }
      const run=el('button',title(action.label));run.type='submit';run.className='button primary';
      form.append(run);
      form.onsubmit=async event=>{
        event.preventDefault();
        if(run.disabled||signal.aborted)return;
        if(action.method!=='GET' && !doc.defaultView?.confirm(t('تأكيد الإجراء — ','Confirm action — ')+title(action.label)))return;
        const data:Record<string,string>={};
        new FormData(form).forEach((v,k)=>{data[k]=String(v);});
        run.disabled=menu.disabled=group.disabled=true;
        result.textContent=t('جارٍ التنفيذ…','Working…');
        try{
          const value=await api.runPlayerAction(action,data,signal);
          if(signal.aborted)return;
          result.textContent=t('تم بنجاح','Done');
          if(action.path.endsWith('.pgn')&&typeof value==='string'){
            const a=el('a');a.href=URL.createObjectURL(new Blob([value],{type:'application/x-chess-pgn'}));a.download='study.pgn';a.click();
            setTimeout(()=>URL.revokeObjectURL(a.href),1000);
          }else{
            const show=(v:unknown,host:HTMLElement)=>{
              if(v===null||v===undefined)return;
              if(typeof v!=='object'){host.append(el('bdi',String(v)));return;}
              const list=el('dl');
              for(const [key,val] of Object.entries(v)){
                const row=el('dd');show(val,row);list.append(el('dt',labels(key)),row);
              }
              host.append(list);
            };
            show(value,result);
            if(family==='study-partner' && value && typeof value==='object'){
              if('id' in value && 'version' in value){
                known[family]=String(value.id);known.version=String(value.version);
              }else if('turn' in value){
                known[family]=data.id!;
                known.version=String(Number(data.expectedVersion)+1);
                const version=form.querySelector<HTMLInputElement>('[name=expectedVersion]');
                if(version)version.value=known.version;
              }
            }
            if(value && typeof value==='object' && 'id' in value && typeof value.id==='string'){
              const type=action.path.split('/').at(-1)!;
              if(['courses','studies','teams','chapters','lessons','steps','tournaments'].includes(type))known[type]=value.id;
              if(type==='studies')delete known.chapters;
            }
          }
        }catch(e){
          if(!signal.aborted)result.textContent=t('تعذّر التنفيذ. ','Unable to complete. ')+(e instanceof Error?e.message:'');
        }finally{run.disabled=menu.disabled=group.disabled=false;}
      };
    };
    menu.onchange=()=>render(items[Number(menu.value)]!);
    const change=()=>{
      menu.replaceChildren();
      items.forEach((a,i)=>{if(a.group===group.value)option(menu,String(i),title(a.label));});
      render(items[Number(menu.value)]!);
    };
    group.onchange=change;change();
  };
  open.onclick=()=>{if(user)void launch();};
  modal.onclose=clear;
  return {
    session(id=''){
      if(user!==id){clear();if(modal.open)modal.close();}
      user=id;open.hidden=!user;
    },
    dispose(){clear();if(modal.open)modal.close();open.onclick=null;modal.onclose=null;open.hidden=true;},
  };
}
