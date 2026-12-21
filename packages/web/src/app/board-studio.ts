// Native selects remain the keyboard and persistence controls. The sample
// buttons use the same change event, including when storage is unavailable.
export function boardStudio(doc:Document) {
  const preview=doc.getElementById('board-preview');
  if(!preview)return ()=>{};
  const position=['rnbqkbnr','pppppppp','','','','','PPPPPPPP','RNBQKBNR'];
  preview.replaceChildren();
  for(let rank=0;rank<8;rank++){
    for(let file=0;file<8;file++){
      const cell=doc.createElement('span');
      cell.className='settings-square'+((rank+file)%2?' dark':'');
      const role=position[rank]![file];
      if(role){
        const piece=doc.createElement('span');
        piece.className='settings-piece cb-p-'+(rank<2?'b':'w')+role.toLowerCase();
        cell.append(piece);
      }
      preview.append(cell);
    }
  }
  const disposers:Array<()=>void>=[];
  for(const id of ['board','pieces']){
    const select=doc.getElementById('settings-'+id) as HTMLSelectElement;
    const samples=doc.getElementById(id+'-samples')!;
    const buttons=Array.from(select.options,option=>{
      const b=doc.createElement('button');
      b.type='button';
      b.className='studio-sample';
      b.dataset.sample=option.value;
      const visual=doc.createElement('span');
      visual.setAttribute('aria-hidden','true');
      if(id==='board'){
        visual.className='studio-tile';
        visual.dataset.board=option.value;
        for(let i=0;i<4;i++)visual.append(doc.createElement('i'));
      }else{
        visual.className='studio-knight';
        const image=doc.createElement('img');
        image.src='/piece/'+(option.value==='classic'?'cburnett':option.value)+'/wN.svg';
        image.alt='';
        visual.append(image);
      }
      b.append(visual,doc.createElement('span'));
      b.onclick=()=>{
        select.value=option.value;
        select.dispatchEvent(new Event('change',{bubbles:true}));
      };
      return b;
    });
    samples.replaceChildren(...buttons);
    const sync=()=>buttons.forEach((button,index)=>{
      const option=select.options[index]!;
      button.setAttribute('aria-pressed',String(option.selected));
      button.lastElementChild!.textContent=option.text;
    });
    sync();
    const observer=new MutationObserver(sync);
    observer.observe(select,{childList:true,subtree:true,characterData:true});
    select.addEventListener('change',sync);
    disposers.push(()=>{observer.disconnect();select.removeEventListener('change',sync);samples.replaceChildren();});
  }
  const woodKit=doc.getElementById('wood-kit');
  const useWood=()=>{
    for(const [id,value] of [['board','walnut'],['pieces','carved']] as const){
      const select=doc.getElementById('settings-'+id) as HTMLSelectElement;
      select.value=value;
      select.dispatchEvent(new Event('change',{bubbles:true}));
    }
  };
  woodKit?.addEventListener('click',useWood);
  return ()=>{
    woodKit?.removeEventListener('click',useWood);
    disposers.forEach(dispose=>dispose());
  };
}
