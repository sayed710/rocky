const ms=86400000;
export type Progress=Map<number,boolean>;

export function streak(days:Progress,today:number){
  let cursor=days.get(today)?today:today-1;
  let count=0;
  while(days.get(cursor--))count++;
  return count;
}

export function dailyCalendar(doc:Document,t:(ar:string,en:string)=>string,locale:string,
  days:Progress,today:number,selected:number,openDay:(day:number)=>void){
  const make=<K extends keyof HTMLElementTagNameMap>(tag:K,label='')=>{
    const node=doc.createElement(tag);node.textContent=label;return node;
  };
  const first=Math.max(0,today-364);
  const root=make('section');root.className='daily-calendar';
  const date=(day:number)=>new Date(ms*day);
  const format=(day:number,options:Intl.DateTimeFormatOptions)=>
    date(day).toLocaleDateString(locale,{...options,timeZone:'UTC',calendar:'gregory'});
  const heading=make('strong');heading.role='status';
  const controls=make('div');controls.className='daily-controls';
  function action(label:string,fn:()=>void){
    const b=make('button',label);b.type='button';b.className='button';b.onclick=fn;
    controls.append(b);return b;
  }
  let month=selected;
  const grid=make('div');grid.className='daily-grid';
  const prev=action(t('السابق','Previous'),()=>{month=start(month,-1);draw();});
  const jump=action(t('اليوم','Today'),()=>openDay(today));
  const next=action(t('التالي','Next'),()=>{month=start(month,1);draw();});
  function start(day:number,delta=0){
    const d=date(day);
    return Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+delta,1)/ms;
  }
  function draw(){
    const begin=start(month),end=start(month,1);
    heading.textContent=format(begin,{month:'long',year:'numeric'});
    prev.disabled=begin<=first;next.disabled=end>today;
    jump.disabled=selected===today&&start(today)===begin;
    grid.replaceChildren();
    for(let i=0;i<7;i++)grid.append(make('small',format(4+i,{weekday:'narrow'})));
    for(let i=0;i<(date(begin).getUTCDay()+6)%7;i++)grid.append(make('span'));
    for(let day=begin;day<end;day++){
      const b=make('button',format(day,{day:'numeric'}));b.type='button';
      b.dataset.day=String(day);b.disabled=day<first||day>today;
      b.setAttribute('aria-pressed',String(selected===day));
      if(day===today)b.setAttribute('aria-current','date');
      const solved=days.has(day);
      if(solved)b.append(make('sup','✓'));
      b.setAttribute('aria-label',format(day,{dateStyle:'long'})+
        (solved?t('، تم الحل',', solved'):''));
      b.onclick=()=>openDay(day);
      grid.append(b);
    }
  }
  root.append(heading,controls,grid,make('small',t(
    'آخر ٣٦٥ يومًا بتوقيت UTC. ✓ تم الحل. الأيام السابقة للتدريب فقط.',
    'Last 365 days in UTC. ✓ Solved. Past days are for practice only.')));
  draw();return root;
}
