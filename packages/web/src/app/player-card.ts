import type { PlayerCard, UsersApi } from '../api/client.js';

// Only a fixed-size RGB frame leaves the device, without file metadata or active content.
const size=160;
async function crop(file:File,doc:Document){
  if(!['image/png','image/jpeg','image/webp'].includes(file.type)||file.size>5*1024*1024)throw Error('image');
  const image=await createImageBitmap(file);
  try{
    const canvas=doc.createElement('canvas');canvas.width=canvas.height=size;
    const ctx=canvas.getContext('2d')!;
    ctx.fillStyle='#fff';ctx.fillRect(0,0,size,size);
    const edge=Math.min(image.width,image.height);
    ctx.drawImage(image,(image.width-edge)/2,(image.height-edge)/2,edge,edge,0,0,size,size);
    const data=ctx.getImageData(0,0,size,size).data;
    let bytes='';
    for(let i=0;i<data.length;i+=4)bytes+=String.fromCharCode(data[i]!,data[i+1]!,data[i+2]!);
    return btoa(bytes);
  }finally{image.close();}
}

export function renderPlayerCard(host:HTMLElement,api:UsersApi,handle:string,own:boolean,ar:boolean){
  const doc=host.ownerDocument;
  const t=(en:string,arabic:string)=>ar?arabic:en;
  function tag<K extends keyof HTMLElementTagNameMap>(kind:K,text=''){
    const el=doc.createElement(kind);el.textContent=text;return el;
  }
  const root=tag('section');
  host.replaceChildren(root);
  const status=tag('div');status.setAttribute('role','status');
  let refresh=()=>{};
  function show(card:PlayerCard,editing=false,initial=card){
    refresh=()=>show(card);
    root.className='player-card';
    const photo=tag('div'),body=tag('div'),actions=tag('div');
    actions.className='card-actions';photo.className='card-photo';
    root.replaceChildren(photo,body);body.append(actions,status);
    const button=(text:string,run:()=>void)=>{
      const b=tag('button',text);b.type='button';b.className='button';b.onclick=run;actions.append(b);return b;
    };
    let pixels=initial.photo;
    function preview(){
      photo.replaceChildren();
      if(!pixels){photo.textContent=handle.charAt(0).toUpperCase();return;}
      const canvas=tag('canvas');canvas.width=canvas.height=size;
      canvas.setAttribute('role','img');canvas.setAttribute('aria-label',handle);
      const ctx=canvas.getContext('2d')!,img=ctx.createImageData(size,size),rgb=atob(pixels);
      for(let i=0,j=0;i<img.data.length;i+=4){
        for(let k=0;k<3;k++)img.data[i+k]=rgb.charCodeAt(j++);
        img.data[i+3]=255;
      }
      ctx.putImageData(img,0,0);photo.append(canvas);
    }
    preview();
    if(!editing){
      for(const text of [card.flair+' '+(card.name||handle),card.location,card.bio,card.about]){
        if(text){const line=tag('p',text.trim());line.dir='auto';body.insertBefore(line,actions);}
      }
      if(own)button(t('Edit profile','تعديل الملف الشخصي'),()=>{status.textContent='';show(card,true);});
      return;
    }
    const fields=tag('fieldset');body.prepend(fields);
    fields.append(tag('legend',t('Public profile · visible to everyone','ملف عام · المعلومات ظاهرة للجميع')));
    const file=tag('input');file.type='file';file.accept='image/jpeg,image/png,image/webp';
    const upload=tag('label',t('Photo · up to 5 MB','صورة · حتى 5 ميجابايت'));upload.append(file);fields.append(upload);
    const draft={...initial};
    for(const [key,title,max] of [['name',t('Display name','الاسم الظاهر'),60],['location',t('Country or city','البلد أو المدينة'),60],['bio',t('Short bio','نبذة قصيرة'),50],['about',t('About me','عني'),1200]] as const){
      const label=tag('label',title),input=key==='about'?tag('textarea'):tag('input');
      input.name=key;input.value=initial[key];input.maxLength=max;input.dir='auto';
      const count=tag('small');
      const update=()=>{draft[key]=input.value;count.textContent=input.value.length+' / '+max;};
      input.oninput=update;update();label.append(input,count);fields.append(label);
    }
    const flair=tag('select'),label=tag('label',t('Badge','الشارة'));
    for(const value of ['','♞','♜','♛','♟','★']){
      const option=tag('option',value||t('None','بدون'));option.value=value;flair.append(option);
    }
    flair.value=initial.flair;label.append(flair);fields.append(label);
    let deferred=false;
    refresh=()=>{
      if(fields.disabled){deferred=true;return;}
      show(card,true,{...draft,photo:pixels,flair:flair.value});
    };
    const remove=button(t('Remove photo','حذف الصورة'),()=>{pixels='';file.value='';preview();status.textContent='';});
    const cancel=button(t('Cancel','إلغاء'),()=>{status.textContent='';show(card);});
    const save=button(t('Save profile','حفظ الملف'),async()=>{
      busy(true);
      try{
        const saved=await api.saveCard(handle,{...draft,photo:pixels,flair:flair.value});
        status.textContent=t('Saved','تم الحفظ');show(saved);
      }catch{status.textContent=t('Save failed. Reload to check for changes.','تعذّر الحفظ. حدّث الصفحة للتحقق من التغييرات.');}
      finally{busy(false);}
    });
    save.classList.add('primary');
    function busy(value:boolean){
      fields.disabled=save.disabled=cancel.disabled=remove.disabled=value;
      if(!value&&deferred&&root.contains(fields))refresh();
    }
    file.onchange=async()=>{
      const input=file.files?.[0];if(!input)return;
      busy(true);status.textContent='';
      try{pixels=await crop(input,doc);preview();}
      catch{file.value='';status.textContent=t('Choose a JPEG, PNG or WebP up to 5 MB.','اختر صورة JPEG أو PNG أو WebP حتى 5 ميجابايت.');}
      finally{busy(false);}
    };
  }
  void api.card(handle).then(card=>show(card)).catch(()=>{
    refresh=()=>{root.textContent=t('Could not load the profile.','تعذّر تحميل الملف.');};refresh();
  });
  return (arabic:boolean)=>{ar=arabic;status.textContent='';refresh();};
}
