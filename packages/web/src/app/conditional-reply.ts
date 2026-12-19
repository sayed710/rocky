import type { GambitClient } from '../api/client.js';

/** Remount on a new position or identity. Never put a private line in storage. */
export function renderConditionalReply(root:HTMLElement, api:GambitClient, gameId:string, ply:number, ar:boolean) {
  const doc=root.ownerDocument;
  const details=doc.createElement('details');
  const title=doc.createElement('summary');
  title.textContent=ar?'رد شرطي':'Conditional reply';
  const note=doc.createElement('p');
  note.textContent=ar?'لو لعب خصمك النقلة المتوقعة، هنلعب ردّك حتى لو خرجت. أي نقلة تانية تلغي الرد.':'If your opponent plays this move, your reply is played even offline. Any other move cancels it.';
  const form=doc.createElement('form');
  const field=(name:string,label:string,example:string)=>{
    const wrap=doc.createElement('label');
    const input=doc.createElement('input');
    input.dir='ltr';input.name=name;input.placeholder=example;input.required=true;
    input.autocomplete='off';input.maxLength=5;input.spellcheck=false;
    input.pattern='[a-hA-H][1-8][a-hA-H][1-8][qrbnQRBN]?';
    wrap.append(label,input);form.append(wrap);return input;
  };
  const expected=field('expected',ar?'نقلة الخصم':'Opponent move','e2e4');
  const reply=field('reply',ar?'ردّي':'My reply','e7e5');
  const submit=doc.createElement('button'),clear=doc.createElement('button');
  submit.type='submit';clear.type='button';
  submit.textContent=ar?'حفظ الرد':'Save reply';clear.textContent=ar?'إلغاء الرد':'Cancel reply';
  const status=doc.createElement('p');
  status.setAttribute('role','status');
  form.append(submit,clear,status);details.append(title,note,form);root.replaceChildren(details);
  let busy=false;
  function disableInputs(disabled:boolean){
    expected.disabled=reply.disabled=submit.disabled=clear.disabled=disabled;
  }
  // The toggle event is queued. Lock before the browser exposes the form.
  disableInputs(true);
  title.onclick=()=>{disableInputs(true);};
  async function request(action:'read'|'save'|'clear'){
    if(busy||!details.isConnected)return;
    busy=true;
    disableInputs(true);
    status.textContent=ar?'جارٍ التحديث…':'Updating…';
    try{
      const result=await api.users.conditionalReply(gameId,{ply,action,...(action==='save'
        ?{expected:expected.value.toLowerCase(),reply:reply.value.toLowerCase()}: {})});
      if(!details.isConnected)return;
      expected.value=result.expected;reply.value=result.reply;
      status.textContent=result.reply?(ar?'الرد محفوظ':'Reply saved'):(ar?'مفيش رد محفوظ':'No saved reply');
      clear.hidden=!result.reply;
    }catch(error){
      status.textContent=(error as {status?:number}).status===422
        ?(ar?'راجع قانونية النقلتين.':'Check that both moves are legal.')
        :(ar?'تعذّر التحديث. اقفل القسم وافتحه للمحاولة تاني.':'Update failed. Reopen to retry.');
    }finally{
      busy=false;disableInputs(!details.open);
    }
  }
  details.ontoggle=()=>{if(details.open)void request('read');};
  form.onsubmit=e=>{e.preventDefault();void request('save');};
  clear.onclick=()=>void request('clear');
}
