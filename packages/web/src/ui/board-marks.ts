import type {I18n} from '../i18n/manager.js';

/** Local annotations are attached to algebraic squares, never the game move stream. */
export function boardMarks(board:HTMLElement,tools:HTMLElement,i18n:I18n){
  const doc=board.ownerDocument;
  const ns='http://www.w3.org/2000/svg';
  const svg=doc.createElementNS(ns,'svg');
  svg.setAttribute('viewBox','0 0 800 800');
  svg.setAttribute('aria-hidden','true');
  svg.setAttribute('class','board-marks');
  const colors=['#e87a13','#1764c4','#b22238','#087f50'];
  const marks=new Map<string,number>();
  let flipped=false,enabled=false,start='',fen='';
  let drag:{from:string;id:number;color:number}|undefined;
  const button=()=>{const b=doc.createElement('button');b.type='button';b.className='button';return b;};
  const toggle=button(),clear=button(),palette=doc.createElement('select'),help=doc.createElement('small');
  tools.classList.add('mark-tools');
  tools.replaceChildren(toggle,palette,clear,help);
  const localize=()=>{
    const ar=i18n.locale==='ar';
    const index=palette.selectedIndex;
    const labels=ar?['برتقالي','أزرق','أحمر','أخضر']:['Orange','Blue','Red','Green'];
    palette.replaceChildren(...labels.map(text=>{const o=doc.createElement('option');o.textContent=text;return o;}));
    palette.selectedIndex=Math.max(0,index);
    palette.setAttribute('aria-label',ar?'لون الرسم':'Drawing color');
    clear.textContent=ar?'مسح الرسم':'Clear marks';
    toggle.textContent=enabled?(ar?'إنهاء الرسم':'Stop drawing'):(ar?'ارسم على الرقعة':'Draw on board');
    toggle.setAttribute('aria-pressed',String(enabled));
    help.textContent=ar?'اختار مربعين لرسم سهم أو نفس المربع مرتين لدائرة. كرّر لإزالة العلامة.':
      'Choose two squares for an arrow, or the same square twice for a circle. Repeat to remove.';
    help.hidden=palette.hidden=!enabled;
    clear.hidden=!enabled&&!marks.size;
  };
  const unsubscribe=i18n.onLocaleChange(localize);
  const center=(v:number)=>50+100*(flipped?7-v:v);
  function draw(){
    svg.replaceChildren();
    clear.hidden=!enabled&&!marks.size;
    if(!marks.size&&!start){svg.remove();return;}
    const entries=[...marks];
    if(start)entries.push([start+start,palette.selectedIndex]);
    for(const [key,color] of entries){
      const x=center(key.charCodeAt(0)-97),y=center(8-Number(key[1]));
      const dx=center(key.charCodeAt(2)-97)-x,dy=center(8-Number(key[3]))-y;
      const length=Math.hypot(dx,dy);
      const shape=doc.createElementNS(ns,'path');
      shape.setAttribute('data-mark',key);
      shape.setAttribute('transform','translate('+x+' '+y+') rotate('+Math.atan2(dy,dx)*180/Math.PI+')');
      shape.setAttribute('fill',colors[color]!);
      shape.setAttribute('fill-rule','evenodd');
      shape.setAttribute('d',length?
        'M12 -8 H'+(length-38)+' V-21 L'+(length-5)+' 0 L'+(length-38)+' 21 V8 H12Z':
        'M-45 0a45 45 0 1 0 90 0a45 45 0 1 0 -90 0 M-36 0a36 36 0 1 0 72 0a36 36 0 1 0 -72 0');
      svg.append(shape);
    }
    board.append(svg);
  }
  function reset(){
    start='';drag=undefined;marks.clear();draw();
  }
  function mark(key:string,color:number){
    if(marks.get(key)===color)marks.delete(key);
    else{
      if(marks.size>=64&&!marks.has(key))marks.delete(marks.keys().next().value!);
      marks.set(key,color);
    }
    start='';draw();
  }
  toggle.onclick=()=>{enabled=!enabled;start='';drag=undefined;localize();draw();};
  clear.onclick=reset;
  palette.onchange=draw;
  const square=(target:EventTarget|null)=>{
    const cell=(target as Element|null)?.closest?.<HTMLElement>('[data-square]');
    return cell&&board.contains(cell)?cell.dataset.square:undefined;
  };
  function down(e:PointerEvent){
    const from=square(e.target);
    if(!from)return;
    if(e.button===2){
      e.preventDefault();e.stopImmediatePropagation();
      drag={from,id:e.pointerId,color:e.shiftKey?1:e.ctrlKey?2:e.altKey?3:palette.selectedIndex};
      board.setPointerCapture(e.pointerId);
    }else if(enabled)e.stopImmediatePropagation();
    else reset();
  }
  function up(e:PointerEvent){
    if(!drag||drag.id!==e.pointerId)return;
    const {from,color}=drag;drag=undefined;
    const to=square(doc.elementFromPoint(e.clientX,e.clientY));
    if(to)mark(from+to,color);
  }
  function cancel(e:PointerEvent){if(drag?.id===e.pointerId)drag=undefined;}
  function activate(e:MouseEvent|KeyboardEvent){
    if('key' in e){
      if(e.key==='Escape'&&enabled){
        e.preventDefault();e.stopImmediatePropagation();
        enabled=false;start='';drag=undefined;localize();draw();return;
      }
      if(e.repeat&&enabled&&['Enter',' ','Spacebar'].includes(e.key)){
        e.stopImmediatePropagation();e.preventDefault();return;
      }
      if(!['Enter',' ','Spacebar'].includes(e.key)&&e.code!=='Space')return;
    }
    const sq=square(e.target);
    if(!sq||!enabled)return;
    e.stopImmediatePropagation();e.preventDefault();
    if(start)mark(start+sq,palette.selectedIndex);
    else{start=sq;draw();}
  }
  function menu(e:MouseEvent){if(square(e.target))e.preventDefault();}
  const listeners=new AbortController();
  const options={capture:true,signal:listeners.signal};
  board.addEventListener('pointerdown',down,options);
  board.addEventListener('pointerup',up,options);
  board.addEventListener('lostpointercapture',cancel,options);
  board.addEventListener('pointercancel',cancel,options);
  board.addEventListener('contextmenu',menu,options);
  board.addEventListener('click',activate,options);
  board.addEventListener('keydown',activate,options);
  localize();
  return {
    render(black:boolean,position:string){
      flipped=black;
      if(fen!==position){fen=position;reset();}
      else if(marks.size||start)draw();
    },
    dispose(){listeners.abort();unsubscribe();svg.remove();tools.replaceChildren();},
  };
}
