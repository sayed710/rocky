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
  const tail=field('continuation',i18n.t('game.conditional.tail'),'g1f3 b8c6 f1c4 g8f6');
  tail.required=false;
  tail.removeAttribute('pattern');
  tail.maxLength=1535;
  tail.parentElement!.style.gridColumn='1 / -1';
  // A different trigger creates a new line. Don't inherit the previous tail.
  expected.oninput=()=>{tail.value='';};
  const submit=doc.createElement('button'),clear=doc.createElement('button');
  submit.type='submit';clear.type='button';
  submit.textContent=i18n.t('game.conditional.save');clear.textContent=i18n.t('game.conditional.cancel');
  const status=doc.createElement('p');
  status.setAttribute('role','status');
  const options=doc.createElement('ul');
  form.append(submit,clear,status);details.append(title,note,form,options);root.replaceChildren(details);
  let busy=false;
  function disableInputs(disabled:boolean){
    options.querySelectorAll('button').forEach(button=>{button.disabled=disabled;});
    expected.disabled=reply.disabled=tail.disabled=submit.disabled=clear.disabled=disabled;
  }
  // The toggle event is queued. Lock before the browser exposes the form.
  disableInputs(true);
  title.onclick=()=>{disableInputs(true);};
  async function request(action:'read'|'add'|'clear'|'remove', move?:string){
    if(busy||!details.isConnected)return;
    busy=true;
    disableInputs(true);
    status.textContent=i18n.t('game.conditional.updating');
    try{
      const result=await api.users.conditionalReply(gameId,{ply,action,...(action==='add'
        ?{expected:expected.value.toLowerCase(),reply:reply.value.toLowerCase(),continuation:tail.value.trim().toLowerCase()}: move ? {expected:move} : {})});
      if(!details.isConnected)return;
      const lines=result.expected?[result,...(result.alternatives??[])]:[];
      const selected=action==='add'?lines.find(line=>line.expected===expected.value.toLowerCase()):undefined;
      expected.value=selected?.expected??result.expected;
      reply.value=selected?.reply??result.reply;
      tail.value=(selected??result).continuation??'';
      options.replaceChildren();
      for(const line of lines){
        const row=doc.createElement('li');
        const edit=doc.createElement('button');
        const remove=doc.createElement('button');
        edit.type=remove.type='button';
        edit.dir='ltr';
        edit.textContent=(line.continuation?.split('|')??['']).map(path=>
          [line.expected,line.reply,...(path?path.split(' '):[])].join(' → ')).join('\n');
        edit.style.whiteSpace='pre-wrap';
        edit.title=i18n.t('game.conditional.edit');
        edit.onclick=()=>{
          expected.value=line.expected;
          reply.value=line.reply;
          tail.value=line.continuation??'';
          reply.focus();
          reply.select();
        };
        remove.textContent=i18n.t('game.conditional.remove');
        remove.setAttribute('aria-label',remove.textContent+' '+line.expected);
        remove.onclick=()=>void request('remove',line.expected);
        row.append(edit,remove);
        options.append(row);
      }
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
  form.onsubmit=e=>{e.preventDefault();void request('add');};
  clear.onclick=()=>void request('clear');
}
