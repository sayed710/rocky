import type { I18nManager } from '../i18n/manager.js';
import type { GambitClient } from '../api/client.js';

/** Remount on a new position or identity. Never put a private line in storage. */
export function renderConditionalReply(root:HTMLElement, api:GambitClient, gameId:string, ply:number, i18n:I18nManager) {
  const doc=root.ownerDocument;
  const details=doc.createElement('details');
  const title=doc.createElement('summary');
  title.textContent=i18n.t('game.conditional.title');
  const note=doc.createElement('p');
  note.textContent=i18n.t('game.conditional.note');
  const form=doc.createElement('form');
  const field=(name:string,label:string,example:string)=>{
    const wrap=doc.createElement('label');
    const input=doc.createElement('input');
    input.dir='ltr';input.name=name;input.placeholder=example;input.required=true;
    input.autocomplete='off';input.maxLength=5;input.spellcheck=false;
    input.pattern='[a-hA-H][1-8][a-hA-H][1-8][qrbnQRBN]?';
    wrap.append(label,input);form.append(wrap);return input;
  };
  const expected=field('expected',i18n.t('game.conditional.expected'),'e2e4');
  const reply=field('reply',i18n.t('game.conditional.reply'),'e7e5');
  const submit=doc.createElement('button'),clear=doc.createElement('button');
  submit.type='submit';clear.type='button';
  submit.textContent=i18n.t('game.conditional.save');clear.textContent=i18n.t('game.conditional.cancel');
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
    status.textContent=i18n.t('game.conditional.updating');
    try{
      const result=await api.users.conditionalReply(gameId,{ply,action,...(action==='save'
        ?{expected:expected.value.toLowerCase(),reply:reply.value.toLowerCase()}: {})});
      if(!details.isConnected)return;
      expected.value=result.expected;reply.value=result.reply;
      status.textContent=result.reply?(i18n.t('game.conditional.saved')):(i18n.t('game.conditional.empty'));
      clear.hidden=!result.reply;
    }catch(error){
      status.textContent=(error as {status?:number}).status===422
        ?(i18n.t('game.conditional.illegal'))
        :(i18n.t('game.conditional.failed'));
    }finally{
      busy=false;disableInputs(!details.open);
    }
  }
  details.ontoggle=()=>{if(details.open)void request('read');};
  form.onsubmit=e=>{e.preventDefault();void request('save');};
  clear.onclick=()=>void request('clear');
}
