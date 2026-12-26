// The shell survives route changes. Keep each ordinary link usable without opening its shortcuts.
type Item = [string, string, string, string, string?];
/** What the shortcuts below it have in common, in Arabic and in English. */
type Heading = [string, string];
const isItem = (entry: Item | Heading): entry is Item => entry.length > 2;
const menus: Record<string, (Item | Heading)[]> = {
  lobby: [
    ['♟','إنشاء مباراة','Create a game','/','#create-seek'],
    ['♞','اللعب ضد الحاسوب','Play a bot','/','#play-bot'],
    ['☷','طلبات المباريات','Open seeks','/','.home-seeks'],
    ['◉','شاهد المباريات','Watch live games','/watch'],
    ['♛','بطولات العالم مباشرة','Live world events','/broadcasts'],
    ['⚔','البطولات','Tournaments','/tournaments'],
  ],
  courses: [
    ['تدريب','Practice'],
    ['✓','تدريب اليوم','Today’s training','/training'],
    ['♗','دروس تفاعلية','Guided lessons','/','[data-practice=lessons]'],
    ['♘','تدريب الافتتاحيات','Opening trainer','/openings'],
    ['♔','تدريب النهايات','Endgame trainer','/endgames'],
    ['↺','تعلّم من أخطائك','Learn from your mistakes','/mistakes'],
    ['◔','تحليل مبارياتي','My games, studied','/insights'],
    ['ألغاز','Puzzles'],
    ['✦','لغز اليوم','Daily puzzle','/','[data-practice=daily]'],
    ['◎','ألغاز على مستواك','Puzzles at your level','/puzzles'],
    ['↗','سلسلة الألغاز','Puzzle streak','/puzzles/streak'],
    ['◷','تحدّي السرعة','Puzzle sprint','/','[data-practice=three]'],
    ['▦','مواضيع الألغاز وقوتك فيها','Puzzle themes and strengths','/puzzles/themes'],
    ['♜','مات في نقلتين','Mate in two','/','[data-practice=tactics]'],
    ['☷','مكتبة الألغاز','Puzzle library','/puzzles/library'],
    ['للمتعة','For fun'],
    ['♕','شطرنج فردي','Solo chess','/solo'],
    ['?','خمّن التقييم','Guess the rating','/guess-the-rating'],
    ['الرقعة','Board'],
    ['⌕','رقعة التحليل','Analysis board','/analysis'],
    ['⇩','استيراد مباراة','Import a game','/analysis','#lab-import'],
    ['▤','الدراسات','Studies','/studies'],
    ['♙','رقعة حرّة','Free board','/','[data-practice=board]'],
  ],
  profile: [
    ['◎','ملفي الشخصي','My profile','/profile'],
    ['▤','سجل المباريات','Game history','/profile','#profile-games-filter'],
    ['◔','تحليل مبارياتي','My games, studied','/insights'],
    ['⇩','استيراد مباراة','Import a game','/analysis','#lab-import'],
    ['⚙','إعدادات الرقعة','Board settings','','#open-settings'],
  ],
  tournaments: [
    ['✧','التسجيل مفتوح','Registration open','/tournaments','registration'],
    ['◉','بطولات جارية','In progress','/tournaments','running'],
    ['✓','بطولات منتهية','Finished','/tournaments','finished'],
    ['♛','الدوري الأسبوعي','Weekly league','/tournaments','#league-season'],
  ],
  leaderboard: [
    ['♛','كل السرعات','All speeds','/leaderboard'],
    ['ϟ','خاطف','Bullet','/leaderboard?speed=bullet'],
    ['◴','سريع جدًا','Blitz','/leaderboard?speed=blitz'],
    ['◷','سريع','Rapid','/leaderboard?speed=rapid'],
  ],
  teams: [
    ['♟','تصفّح الفرق','Browse teams','/teams'],
    ['⚲','ابحث عن فريق','Find a team','/teams','#team-search-input'],
  ],
  messages: [
    ['✉','صندوق الوارد','Inbox','/messages'],
    ['◎','ابحث عن لاعب','Find a player','','#search-input'],
    ['♟','تصفّح الفرق','Browse teams','/teams'],
  ],
};

export function bindHeaderMenus(navigate: (path: string) => void) {
  const nav = document.querySelector('header .nav');
  if (!nav) return;
  // On a phone the links, search and account buttons wait behind one button.
  const menu = document.getElementById('nav-menu');
  const header = nav.closest('header');
  const unfold = (open: boolean) => {
    header?.classList.toggle('nav-open', open);
    menu?.setAttribute('aria-expanded', String(open));
  };
  if (menu) menu.onclick = () => unfold(menu.getAttribute('aria-expanded') !== 'true');
  // Any link in the header, the mark included, and a search lead to another page.
  header?.addEventListener('click', e => { if ((e.target as Element).closest('a')) unfold(false); });
  header?.addEventListener('submit', () => unfold(false));
  const linked = (path: string) => document.querySelector('nav a[href="'+path+'"][data-route]') !== null;
  // A server without a feature takes its links off the page. The menus then leave it out as well.
  const shipped = new Set(Object.values(menus).flat().filter(isItem).map(item => item[3].split('?')[0]!).filter(linked));
  let current: HTMLElement | undefined;
  let timer: number | undefined;
  const arabic = () => document.documentElement.lang === 'ar';
  const close = () => {
    clearTimeout(timer);
    if (!current) return;
    const group = current;
    current = undefined;
    group.querySelector('.nav-toggle')?.setAttribute('aria-expanded','false');
    const panel = group.querySelector<HTMLElement>('.nav-flyout');
    if (panel?.isConnected) panel.hidePopover();
    panel?.replaceChildren();
  };
  function activate(path: string, target?: string) {
    if (path && (!target || location.pathname !== path)) navigate(path);
    if (!target) return;
    if (['registration','running','finished'].includes(target)) {
      const filter = document.querySelector<HTMLSelectElement>('#tournament-state-filter');
      if (filter) {
        filter.value = target;
        filter.dispatchEvent(new Event('change',{bubbles:true}));
        filter.focus();
      }
      return;
    }
    let el = document.querySelector<HTMLElement>(target);
    if (!el || el.closest('[hidden]') || el.matches(':disabled')) {
      el = document.querySelector<HTMLElement>('#auth:not([hidden]) #auth-handle')
        ?? document.querySelector<HTMLElement>('#auth-join:not([hidden])');
    }
    if (!el) return;
    if (el.matches('button')) { el.click(); return; }
    const focus = el.querySelector<HTMLElement>('input,select,button') ?? el;
    if (focus.tabIndex < 0) focus.tabIndex = -1;
    focus.focus({preventScroll:true});
    el.scrollIntoView({block:'center'});
  }
  for (const link of nav.querySelectorAll<HTMLAnchorElement>('a[data-route]')) {
    const route = link.dataset.route!;
    const items = menus[route];
    if (!items) continue;
    const group = document.createElement('div');
    group.className = 'nav-group';
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'nav-toggle';
    toggle.setAttribute('aria-expanded','false');
    const panel = document.createElement('div');
    panel.className = 'nav-flyout';
    panel.id = 'shortcuts-' + route;
    panel.popover = 'manual';
    toggle.setAttribute('aria-controls',panel.id);
    link.before(group);
    group.append(link,toggle,panel);
    const label = () => toggle.setAttribute('aria-label',(arabic()?'قائمة ':'Menu: ') + link.textContent);
    label();
    const observer = new MutationObserver(() => {
      if (!link.isConnected) { if (current === group) close(); observer.disconnect(); group.remove(); }
      else label();
    });
    observer.observe(group,{childList:true,subtree:true});
    function open() {
      clearTimeout(timer);
      if (current === group) return;
      close();
      panel.style.maxHeight='';
      let list: HTMLElement = panel;
      for (const entry of items!) {
        if (!isItem(entry)) {
          const title = document.createElement('strong');
          title.id = panel.id+'-'+panel.childElementCount;
          title.textContent = entry[arabic()?0:1];
          list = document.createElement('div');
          list.setAttribute('role','group');
          list.setAttribute('aria-labelledby',title.id);
          list.append(title);
          panel.append(list);
          continue;
        }
        const [icon,ar,en,path,target] = entry;
        const base = path.split('?')[0]!;
        if (base && shipped.has(base) && !linked(base)) continue;
        if (target === '#search-input' && document.getElementById('search-form')?.hidden) continue;
        const button = document.createElement('button');
        button.type = 'button';
        const glyph = document.createElement('span');
        glyph.setAttribute('aria-hidden','true');
        glyph.textContent = icon;
        button.append(glyph,arabic()?ar:en);
        button.onclick = () => { close(); toggle.focus({preventScroll:true}); unfold(false); activate(path,target); };
        list.append(button);
      }
      current = group;
      toggle.setAttribute('aria-expanded','true');
      panel.showPopover();
      const r = group.getBoundingClientRect();
      const x = arabic()?r.right-panel.offsetWidth:r.left;
      panel.style.left = Math.max(8,Math.min(x,document.documentElement.clientWidth-panel.offsetWidth-8))+'px';
      const below = innerHeight-r.bottom-10;
      const above = below < panel.offsetHeight && r.top > below;
      panel.style.maxHeight = Math.max(60,above?r.top-10:below)+'px';
      panel.style.top = (above?r.top-panel.offsetHeight-2:r.bottom+2)+'px';
    }
    let hovering = false;
    group.onpointerenter = e => {
      if(e.pointerType==='mouse' && current!==group) { hovering=true; open(); }
      else if (current===group) clearTimeout(timer);
    };
    group.onpointerleave = () => {
      if (current===group && !panel.contains(document.activeElement)) timer=window.setTimeout(close,200);
    };
    toggle.onclick = () => {
      if (current===group && !hovering) close();
      else open();
      hovering=false;
    };
    link.addEventListener('click',close);
    group.onkeydown = e => {
      if (e.key==='Escape' && current===group) { e.preventDefault();close();toggle.focus();return; }
      if (e.key!=='ArrowDown' && e.key!=='ArrowUp') return;
      e.preventDefault();
      hovering=false;
      open();
      const choices = Array.from(panel.querySelectorAll('button'));
      const index = choices.findIndex(item=>item===document.activeElement);
      const next = e.key==='ArrowDown'?index+1:index<0?choices.length-1:index-1;
      choices[(next+choices.length)%choices.length]?.focus();
    };
    group.addEventListener('focusout',e => {
      if (current===group && !group.contains(e.relatedTarget as Node|null)) close();
    });
  }
  document.addEventListener('pointerdown',e=>{if(current&&!current.contains(e.target as Node))close();},true);
  document.addEventListener('keydown',e=>{
    if (e.key!=='Escape' || e.defaultPrevented) return;
    if (current) { if (!current.contains(e.target as Node)) close(); return; }
    if (header?.contains(e.target as Node) && menu?.getAttribute('aria-expanded')==='true') { unfold(false); menu.focus(); }
  });
  window.addEventListener('resize',close);
  window.addEventListener('popstate',() => { close(); unfold(false); });
  document.addEventListener('scroll',e=>{if(current && !current.contains(e.target as Node))close();},true);
}
