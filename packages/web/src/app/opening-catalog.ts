/**
 * The openings the trainer teaches (ADR-0190). The player is `side`, and every line ends with a move of theirs.
 * The names follow the table the analysis board uses.
 */
type Words = readonly [en: string, ar: string];
export interface OpeningLine { readonly name: Words; readonly moves: readonly string[]; readonly idea: Words }
export interface Opening {
  readonly id: string;
  readonly side: 'w' | 'b';
  readonly name: Words;
  readonly idea: Words;
  readonly lines: readonly OpeningLine[];
}
export interface OpeningGroup { readonly name: Words; readonly openings: readonly Opening[] }

type Row = readonly [id: string, name: Words, idea: Words, lines: readonly (readonly [name: Words, moves: string, idea: Words])[]];
/** A numbered move inside Arabic would be drawn the wrong way round: e4.1. */
const words = ([en, ar]: Words): Words => [en, ar.replace(/\d*[.…][A-Za-z]\S*\w/g, '\u2066$&\u2069')];
const group = (side: 'w' | 'b', name: Words, rows: readonly Row[]): OpeningGroup => ({
  name: words(name), openings: rows.map(([id, title, idea, lines]) => ({
    id, side, name: words(title), idea: words(idea), lines: lines.map(([line, moves, why]) => ({ name: words(line), moves: moves.split(' '), idea: words(why) })),
  })),
});

export const OPENING_GROUPS: readonly OpeningGroup[] = [
  group('w', ['White with 1.e4', 'الأبيض مع 1.e4'], [
    ['italian', ['Italian Game', 'الافتتاح الإيطالي'],
      ['The bishop on c4 looks at f7, the weakest square around the black king.', 'ينظر الفيل على c4 إلى f7، أضعف مربع حول الملك الأسود.'], [
        [['Quiet Italian', 'الإيطالي الهادئ'], 'e4 e5 Nf3 Nc6 Bc4 Bc5 c3 Nf6 d3 d6 O-O O-O Re1',
          ['Build slowly with c3 and d3. The push d4 comes later, when every piece supports it.', 'ابنِ مركزك بهدوء مع c3 وd3، وادفع d4 لاحقًا عندما تدعمها كل القطع.']],
        [['Centre attack', 'الهجوم في المركز'], 'e4 e5 Nf3 Nc6 Bc4 Bc5 c3 Nf6 d4 exd4 cxd4 Bb4+ Bd2 Bxd2+ Nbxd2 d5 exd5 Nxd5 O-O',
          ['White takes the centre at once. The pawn on d4 is alone, but the pieces are free.', 'يأخذ الأبيض المركز فورًا. البيدق على d4 معزول، لكن القطع حرة.']],
        [['Two Knights: 4.Ng5', 'الحصانان: 4.Ng5'], 'e4 e5 Nf3 Nc6 Bc4 Nf6 Ng5 d5 exd5 Na5 Bb5+ c6 dxc6 bxc6 Be2',
          ['The attack on f7 wins a pawn. Black gets quick development for it, so bring your pieces back in time.', 'الهجوم على f7 يكسب بيدقًا مقابل تطوير سريع للأسود، فأعد قطعك في الوقت المناسب.']],
        [['Fried Liver Attack', 'هجوم الكبد المقلي'], 'e4 e5 Nf3 Nc6 Bc4 Nf6 Ng5 d5 exd5 Nxd5 Nxf7 Kxf7 Qf3+ Ke6 Nc3',
          ['Taking on d5 invites this knight sacrifice. The king has to stand in the middle to keep its own knight.', 'الأخذ على d5 يدعو إلى التضحية بالحصان، فيضطر الملك إلى الوقوف في الوسط ليحمي حصانه.']],
        [['Evans Gambit', 'جامبيت إيفانز'], 'e4 e5 Nf3 Nc6 Bc4 Bc5 b4 Bxb4 c3 Ba5 d4 exd4 O-O',
          ['A pawn for time: the bishop has to move again and White opens the centre.', 'بيدق مقابل الوقت: يتحرك الفيل مرة أخرى ويفتح الأبيض المركز.']],
      ]],
    ['ruy-lopez', ['Ruy Lopez', 'الافتتاح الإسباني'],
      ['The bishop presses the knight that guards e5, and the pressure lasts deep into the game.', 'يضغط الفيل على الحصان الذي يحمي e5، ويستمر الضغط طويلًا في المباراة.'], [
        [['Closed Defence', 'الدفاع المغلق'], 'e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7 Re1 b5 Bb3 d6 c3 O-O h3',
          ['h3 stops the pin on the knight, so that d4 can follow.', 'تمنع h3 تقييد الحصان، فتستطيع أن تلعب d4 بعدها.']],
        [['Exchange Variation', 'تفريع التبادل'], 'e4 e5 Nf3 Nc6 Bb5 a6 Bxc6 dxc6 O-O f6 d4 exd4 Nxd4',
          ['White breaks the black pawns and heads for an ending with a healthy majority on the king’s side.', 'يكسر الأبيض بيادق الأسود ويتجه إلى نهاية له فيها أغلبية سليمة في جناح الملك.']],
        [['Berlin Defence', 'دفاع برلين'], 'e4 e5 Nf3 Nc6 Bb5 Nf6 O-O Nxe4 d4 Nd6 Bxc6 dxc6 dxe5 Nf5 Qxd8+',
          ['The queens come off early. The black king has lost its castling, and White has more space.', 'يُتبادل الوزيران مبكرًا. فقد الملك الأسود حق التبييت، وللأبيض مساحة أكبر.']],
      ]],
    ['scotch', ['Scotch Game', 'الافتتاح الإسكتلندي'],
      ['White opens the centre on move three and gets free pieces at once.', 'يفتح الأبيض المركز في النقلة الثالثة وتتحرر قطعه فورًا.'], [
        [['Mieses Variation', 'تفريع ميزس'], 'e4 e5 Nf3 Nc6 d4 exd4 Nxd4 Nf6 Nxc6 bxc6 e5 Qe7 Qe2 Nd5 c4',
          ['The pawn on e5 chases the knight, and c4 chases it again.', 'يطارد البيدق على e5 الحصان، ثم تطارده c4 مرة أخرى.']],
        [['Classical Variation', 'التفريع الكلاسيكي'], 'e4 e5 Nf3 Nc6 d4 exd4 Nxd4 Bc5 Be3 Qf6 c3 Nge7 Bc4',
          ['Guard the knight on d4 twice, then develop with ease.', 'احمِ الحصان على d4 مرتين، ثم طوّر قطعك بسهولة.']],
        [['Scotch Gambit', 'الجامبيت الإسكتلندي'], 'e4 e5 Nf3 Nc6 d4 exd4 Bc4 Nf6 e5 d5 Bb5 Ne4 Nxd4',
          ['Develop first and take the pawn back later.', 'طوّر أولًا واسترد البيدق لاحقًا.']],
      ]],
    ['vienna', ['Vienna Game', 'افتتاح فيينا'],
      ['The knight guards e4 first, so that the f-pawn is free to attack.', 'يحمي الحصان e4 أولًا، فيصبح بيدق f حرًا في الهجوم.'], [
        [['Vienna Gambit', 'جامبيت فيينا'], 'e4 e5 Nc3 Nf6 f4 d5 fxe5 Nxe4 Nf3 Be7 d4',
          ['Black strikes back in the centre. White keeps the strong pawn on e5 and an open f-file.', 'يرد الأسود في المركز، ويحتفظ الأبيض ببيدق قوي على e5 وبعمود f مفتوح.']],
        [['Vienna Gambit, taken', 'جامبيت فيينا المقبول'], 'e4 e5 Nc3 Nf6 f4 exf4 e5 Ng8 Nf3 d6 d4',
          ['Taking the pawn sends the knight home. White has the whole centre.', 'أخذ البيدق يعيد الحصان إلى مكانه، ويملك الأبيض المركز كله.']],
        [['Quiet bishop', 'الفيل الهادئ'], 'e4 e5 Nc3 Nc6 Bc4 Nf6 d3 Bc5 f4 d6 Nf3',
          ['The f-pawn goes forward before the knight comes to f3, and an attack on the king’s side follows.', 'يتقدم بيدق f قبل أن يأتي الحصان إلى f3، ثم يبدأ الهجوم في جناح الملك.']],
      ]],
    ['kings-gambit', ['King’s Gambit', 'جامبيت الملك'],
      ['A pawn is offered to pull the black one away from the centre and open the f-file.', 'يقدم الأبيض بيدقًا ليبعد بيدق الأسود عن المركز ويفتح عمود f.'], [
        [['Kieseritzky Gambit', 'جامبيت كيزيريتسكي'], 'e4 e5 f4 exf4 Nf3 g5 h4 g4 Ne5 Nf6 Bc4 d5 exd5 Bd6 d4',
          ['h4 breaks the pawn chain before it is firm. Then everything looks at f7.', 'تكسر h4 سلسلة البيادق قبل أن تثبت، ثم تتجه كل القطع نحو f7.']],
        [['Declined with 2…Bc5', 'مرفوض مع 2…Bc5'], 'e4 e5 f4 Bc5 Nf3 d6 c3 Nf6 d4 exd4 cxd4',
          ['The bishop stops White from castling, so close its diagonal with c3 and d4.', 'يمنع الفيل الأبيض من التبييت، فأغلق قطره مع c3 وd4.']],
        [['Falkbeer Countergambit', 'جامبيت فالكبير المضاد'], 'e4 e5 f4 d5 exd5 e4 d3 Nf6 dxe4 Nxe4 Nf3',
          ['Remove the pawn on e4 at once, before it cramps you.', 'أزل البيدق من e4 فورًا قبل أن يضيّق عليك.']],
      ]],
    ['open-sicilian', ['Open Sicilian', 'الصقلي المفتوح'],
      ['White opens the d-file and attacks quickly, before the long-term chances of Black count.', 'يفتح الأبيض عمود d ويهاجم بسرعة قبل أن تظهر فرص الأسود بعيدة المدى.'], [
        [['Najdorf: English Attack', 'نايدورف: الهجوم الإنجليزي'], 'e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6 Be3 e5 Nb3 Be6 f3',
          ['Queen to d2, long castling, then the g-pawn runs.', 'الوزير إلى d2، ثم تبييت طويل، ثم ينطلق بيدق g.']],
        [['Dragon: Yugoslav Attack', 'التنين: الهجوم اليوغوسلافي'], 'e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 g6 Be3 Bg7 f3 O-O Qd2 Nc6 Bc4',
          ['Trade the bishop on g7 with Bh6, and open the h-file.', 'بادل الفيل الموجود على g7 مع Bh6، وافتح عمود h.']],
        [['Sveshnikov Variation', 'تفريع سفيشنيكوف'], 'e4 c5 Nf3 Nc6 d4 cxd4 Nxd4 Nf6 Nc3 e5 Ndb5 d6 Bg5 a6 Na3',
          ['Black has a hole on d5 for the knight. The other knight waits on a3.', 'لدى الأسود ثغرة على d5 للحصان، وينتظر الحصان الآخر على a3.']],
        [['Taimanov Variation', 'تفريع تايمانوف'], 'e4 c5 Nf3 e6 d4 cxd4 Nxd4 Nc6 Nc3 Qc7 Be3 a6 Qd2',
          ['The same plan as in the English Attack works here: castle long.', 'تنجح هنا خطة الهجوم الإنجليزي نفسها: بيّت تبييتًا طويلًا.']],
      ]],
    ['alapin', ['Alapin Sicilian', 'الصقلي: ألابين'],
      ['c3 prepares a full pawn centre, and avoids most Sicilian theory.', 'تجهّز c3 لمركز كامل من البيادق، وتتجنب معظم نظريات الصقلي.'], [
        [['With 2…d5', 'مع 2…d5'], 'e4 c5 c3 d5 exd5 Qxd5 d4 Nf6 Nf3 e6 Bd3',
          ['The queen cannot be chased from c3, but White has easy development and space.', 'لا يمكن مطاردة الوزير من c3، لكن للأبيض تطوير سهل ومساحة.']],
        [['With 2…Nf6', 'مع 2…Nf6'], 'e4 c5 c3 Nf6 e5 Nd5 d4 cxd4 Nf3 Nc6 cxd4 d6 Bc4',
          ['The pawn on e5 takes f6 from the knight. The bishop attacks the one on d5.', 'يحرم البيدق على e5 الحصان من f6، ويهاجم الفيل الحصان على d5.']],
      ]],
    ['against-french', ['Against the French', 'ضد الدفاع الفرنسي'],
      ['White has more space, and the bishop on c8 is shut in by its own pawns.', 'للأبيض مساحة أكبر، والفيل على c8 محبوس خلف بيادقه.'], [
        [['Advance Variation', 'تفريع التقدم'], 'e4 e6 d4 d5 e5 c5 c3 Nc6 Nf3 Qb6 a3',
          ['Black attacks d4. Hold it, and take space on the queen’s side with b4.', 'يهاجم الأسود d4. حافظ عليه، ثم خذ مساحة في جناح الوزير مع b4.']],
        [['Tarrasch Variation', 'تفريع تاراش'], 'e4 e6 d4 d5 Nd2 Nf6 e5 Nfd7 Bd3 c5 c3 Nc6 Ne2',
          ['With the knight on d2 there is no pin, and c3 supports the centre.', 'مع الحصان على d2 لا يوجد تقييد، وتدعم c3 المركز.']],
        [['Exchange Variation', 'تفريع التبادل'], 'e4 e6 d4 d5 exd5 exd5 Nf3 Nf6 Bd3 Bd6 O-O O-O Bg5',
          ['An open and even position, where the first pin counts.', 'وضع مفتوح ومتعادل، والتقييد الأول فيه مهم.']],
      ]],
    ['against-caro', ['Against the Caro-Kann', 'ضد الكارو-كان'],
      ['Black is solid. White takes space, or gains time on the bishop of f5.', 'الأسود متين. يأخذ الأبيض مساحة أو يكسب وقتًا على فيل f5.'], [
        [['Advance Variation', 'تفريع التقدم'], 'e4 c6 d4 d5 e5 Bf5 Nf3 e6 Be2 c5 Be3',
          ['Develop calmly and be ready to open the centre when Black plays c5.', 'طوّر بهدوء واستعد لفتح المركز عندما يلعب الأسود c5.']],
        [['Classical Variation', 'التفريع الكلاسيكي'], 'e4 c6 d4 d5 Nc3 dxe4 Nxe4 Bf5 Ng3 Bg6 h4 h6 Nf3',
          ['h4 asks the bishop where it will go, and gains space for the ending too.', 'تسأل h4 الفيل إلى أين سيذهب، وتكسب مساحة للنهاية أيضًا.']],
        [['Exchange Variation', 'تفريع التبادل'], 'e4 c6 d4 d5 exd5 cxd5 Bd3 Nc6 c3 Nf6 Bf4',
          ['Both bishops stand well, and c3 keeps the centre closed.', 'الفيلان في مكانين جيدين، وتبقي c3 المركز مغلقًا.']],
      ]],
  ]),
  group('w', ['White with 1.d4 and others', 'الأبيض مع 1.d4 وغيرها'], [
    ['queens-gambit', ['Queen’s Gambit', 'جامبيت الوزير'],
      ['The c-pawn attacks d5. Black can take it, but can hardly keep it.', 'يهاجم بيدق c المربع d5. يستطيع الأسود أخذه، لكن يصعب عليه الاحتفاظ به.'], [
        [['Declined', 'المرفوض'], 'd4 d5 c4 e6 Nc3 Nf6 Bg5 Be7 e3 O-O Nf3 h6 Bh4',
          ['Bring the bishop out before e3 closes the way.', 'أخرج الفيل قبل أن تغلق e3 طريقه.']],
        [['Exchange Variation', 'تفريع التبادل'], 'd4 d5 c4 e6 Nc3 Nf6 cxd5 exd5 Bg5 c6 e3 Be7 Bd3',
          ['Later b4 and b5 leave Black with a weak pawn on the c-file.', 'لاحقًا تترك b4 ثم b5 للأسود بيدقًا ضعيفًا على عمود c.']],
        [['Accepted', 'المقبول'], 'd4 d5 c4 dxc4 Nf3 Nf6 e3 e6 Bxc4 c5 O-O',
          ['There is no hurry to take the pawn back. First stop e5 with the knight.', 'لا داعي للعجلة في استرداد البيدق. امنع e5 بالحصان أولًا.']],
        [['Slav Defence', 'الدفاع السلافي'], 'd4 d5 c4 c6 Nf3 Nf6 Nc3 dxc4 a4 Bf5 e3',
          ['a4 stops b5, and then the bishop takes on c4.', 'تمنع a4 نقلة b5، ثم يأخذ الفيل على c4.']],
      ]],
    ['london', ['London System', 'نظام لندن'],
      ['The same solid setup against almost everything: bishop to f4, pawns on d4, e3 and c3.', 'ترتيب متين واحد ضد كل شيء تقريبًا: الفيل إلى f4 والبيادق على d4 وe3 وc3.'], [
        [['Against 1…d5', 'ضد 1…d5'], 'd4 d5 Bf4 Nf6 e3 c5 c3 Nc6 Nd2 e6 Ngf3 Bd6 Bg3',
          ['Let Black take on g3: the h-file opens for your rook.', 'دع الأسود يأخذ على g3، فيُفتح عمود h لرخك.']],
        [['With an early …Qb6', 'مع …Qb6 مبكرة'], 'd4 d5 Bf4 c5 e3 Nc6 c3 Qb6 Qb3 c4 Qc2',
          ['Meet the queen with the queen. After c4 step back, and prepare e4.', 'واجه الوزير بالوزير. وبعد c4 تراجع وجهّز لنقلة e4.']],
        [['Against the king’s fianchetto', 'ضد فيانكيتو الملك'], 'd4 Nf6 Bf4 g6 e3 Bg7 Nf3 O-O Be2 d6 h3',
          ['h3 keeps a home for the bishop when the knight comes to h5.', 'تترك h3 مكانًا للفيل عندما يأتي الحصان إلى h5.']],
      ]],
    ['catalan', ['Catalan Opening', 'الافتتاح الكتالوني'],
      ['The bishop on g2 looks down the long diagonal, and Black can never quite forget it.', 'ينظر الفيل على g2 عبر القطر الطويل، ولا يستطيع الأسود أن ينساه.'], [
        [['Closed', 'المغلق'], 'd4 Nf6 c4 e6 g3 d5 Bg2 Be7 Nf3 O-O O-O Nbd7 Qc2',
          ['The queen supports e4, the move that opens the diagonal.', 'يدعم الوزير نقلة e4 التي تفتح القطر.']],
        [['Open', 'المفتوح'], 'd4 Nf6 c4 e6 g3 d5 Bg2 Be7 Nf3 O-O O-O dxc4 Qc2 a6 Qxc4 b5 Qc2',
          ['The pawn comes back, and the c-file stays under pressure.', 'يعود البيدق، ويبقى عمود c تحت الضغط.']],
      ]],
    ['against-kings-indian', ['Against the King’s Indian', 'ضد الهندي الملكي'],
      ['White takes the whole centre. Black will strike at it, so know where your own play is: on the queen’s side.', 'يأخذ الأبيض المركز كله، وسيضربه الأسود. اعرف أين لعبك أنت: في جناح الوزير.'], [
        [['Classical Variation', 'التفريع الكلاسيكي'], 'd4 Nf6 c4 g6 Nc3 Bg7 e4 d6 Nf3 O-O Be2 e5 O-O Nc6 d5',
          ['The centre closes. White goes for c5, Black for f5.', 'يُغلق المركز. يتجه الأبيض إلى c5 والأسود إلى f5.']],
        [['Sämisch Variation', 'تفريع زيمش'], 'd4 Nf6 c4 g6 Nc3 Bg7 e4 d6 f3 O-O Be3 e5 d5',
          ['f3 makes the centre firm. Castle long and push the g- and h-pawns.', 'تثبّت f3 المركز. بيّت تبييتًا طويلًا وادفع بيدقي g وh.']],
      ]],
    ['english', ['English Opening', 'الافتتاح الإنجليزي'],
      ['White fights for d5 from the side, and keeps the centre pawns back.', 'يصارع الأبيض على d5 من الجانب، ويؤخر بيادق المركز.'], [
        [['Four Knights', 'الأحصنة الأربعة'], 'c4 e5 Nc3 Nf6 Nf3 Nc6 g3 d5 cxd5 Nxd5 Bg2',
          ['A Sicilian with an extra move for White.', 'صقلي معكوس مع نقلة إضافية للأبيض.']],
        [['Symmetrical', 'المتماثل'], 'c4 c5 Nc3 Nc6 g3 g6 Bg2 Bg7 Nf3',
          ['Both bishops hold their diagonals. White breaks first with d4 or a3 and b4.', 'يمسك الفيلان قطريهما. يبدأ الأبيض الكسر مع d4 أو a3 ثم b4.']],
      ]],
    ['reti', ['Réti and King’s Indian Attack', 'ريتي والهجوم الهندي الملكي'],
      ['The king is safe first, and the centre pawns decide later.', 'أمان الملك أولًا، ثم تحسم بيادق المركز لاحقًا.'], [
        [['King’s Indian Attack', 'الهجوم الهندي الملكي'], 'Nf3 d5 g3 Nf6 Bg2 e6 O-O Be7 d3 O-O Nbd2 c5 e4',
          ['e4 and e5 follow, and the pieces gather against the black king.', 'تأتي e4 ثم e5، وتتجمع القطع ضد الملك الأسود.']],
        [['Réti Opening', 'افتتاح ريتي'], 'Nf3 d5 c4 e6 g3 Nf6 Bg2 Be7 O-O O-O b3',
          ['Both bishops go to the long diagonals and press on d5.', 'يذهب الفيلان إلى القطرين الطويلين ويضغطان على d5.']],
      ]],
  ]),
  group('b', ['Black against 1.e4', 'الأسود ضد 1.e4'], [
    ['kings-pawn', ['Answer with 1…e5', 'الرد بـ 1…e5'],
      ['Take your share of the centre, develop, castle. It holds against everything.', 'خذ نصيبك من المركز، ثم طوّر وبيّت. يصمد هذا ضد كل شيء.'], [
        [['Against the Italian', 'ضد الإيطالي'], 'e4 e5 Nf3 Nc6 Bc4 Bc5 c3 Nf6 d3 d6 O-O a6',
          ['a6 makes room for the bishop on a7, where nobody can chase it.', 'تفسح a6 مكانًا للفيل على a7 حيث لا يستطيع أحد مطاردته.']],
        [['Against the Ruy Lopez', 'ضد الإسباني'], 'e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7 Re1 b5 Bb3 d6 c3 O-O h3 Na5',
          ['The knight attacks the bishop, and the c-pawn is free to go to c5.', 'يهاجم الحصان الفيل، ويصبح بيدق c حرًا في التقدم إلى c5.']],
        [['Against the Scotch', 'ضد الإسكتلندي'], 'e4 e5 Nf3 Nc6 d4 exd4 Nxd4 Nf6 Nxc6 bxc6 e5 Qe7 Qe2 Nd5',
          ['The queen pins the pawn on e5 against the white king, and the knight stands in the middle.', 'يقيّد الوزير بيدق e5 أمام الملك الأبيض، ويقف الحصان في الوسط.']],
        [['Against the King’s Gambit', 'ضد جامبيت الملك'], 'e4 e5 f4 exf4 Nf3 d5 exd5 Nf6',
          ['Take the pawn, then open the centre and develop. Do not cling to it.', 'خذ البيدق، ثم افتح المركز وطوّر قطعك، ولا تتمسك به.']],
      ]],
    ['najdorf', ['Sicilian: Najdorf', 'الصقلي: نايدورف'],
      ['a6 keeps the white pieces off b5 and prepares play on the queen’s side.', 'تمنع a6 القطع البيضاء من b5 وتجهّز للعب في جناح الوزير.'], [
        [['Against 6.Be3', 'ضد 6.Be3'], 'e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6 Be3 e5 Nb3 Be6 f3 Be7 Qd2 O-O',
          ['Both sides attack the king on the other wing. Be quick with b5.', 'يهاجم كل طرف الملك في الجناح الآخر. أسرع بنقلة b5.']],
        [['Against 6.Bg5', 'ضد 6.Bg5'], 'e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6 Bg5 e6 f4 Be7 Qf3 Qc7',
          ['Break the pin, guard e5, and get ready for b5.', 'فك التقييد، واحمِ e5، واستعد لنقلة b5.']],
        [['Against 6.Be2', 'ضد 6.Be2'], 'e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6 Be2 e5 Nb3 Be7 O-O O-O',
          ['Take the centre with e5 and watch the d5 square.', 'خذ المركز مع e5 وراقب المربع d5.']],
      ]],
    ['dragon', ['Sicilian: Dragon', 'الصقلي: التنين'],
      ['The bishop on g7 cuts the board from corner to corner.', 'يقطع الفيل على g7 الرقعة من زاوية إلى زاوية.'], [
        [['Yugoslav Attack', 'الهجوم اليوغوسلافي'], 'e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 g6 Be3 Bg7 f3 O-O Qd2 Nc6 O-O-O d5',
          ['When White castles long without Bc4, break in the centre at once.', 'إذا بيّت الأبيض تبييتًا طويلًا دون Bc4، فاكسر المركز فورًا.']],
        [['Classical Variation', 'التفريع الكلاسيكي'], 'e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 g6 Be2 Bg7 O-O O-O Be3 Nc6',
          ['Develop naturally. The break d5 frees everything.', 'طوّر قطعك طبيعيًا. الكسر بـ d5 يحرر كل شيء.']],
      ]],
    ['french', ['French Defence', 'الدفاع الفرنسي'],
      ['Let White have the centre, then hit it with c5 and f6.', 'اترك المركز للأبيض، ثم اضربه بـ c5 وf6.'], [
        [['Winawer Variation', 'تفريع فيناور'], 'e4 e6 d4 d5 Nc3 Bb4 e5 c5 a3 Bxc3+ bxc3 Ne7',
          ['White has two bishops and doubled pawns. The c-file and c4 are yours.', 'للأبيض فيلان وبيدقان مزدوجان، ولك عمود c والمربع c4.']],
        [['Advance Variation', 'تفريع التقدم'], 'e4 e6 d4 d5 e5 c5 c3 Nc6 Nf3 Qb6 Be2 cxd4 cxd4 Nh6',
          ['Everything attacks d4. The knight goes to f5 to join in.', 'كل القطع تهاجم d4، ويذهب الحصان إلى f5 لينضم إليها.']],
        [['Tarrasch Variation', 'تفريع تاراش'], 'e4 e6 d4 d5 Nd2 c5 exd5 exd5 Ngf3 Nc6 Bb5 Bd6',
          ['The bishop on c8 is free at last, for the price of a lone pawn on d5.', 'تحرر الفيل على c8 أخيرًا، مقابل بيدق معزول على d5.']],
        [['Exchange Variation', 'تفريع التبادل'], 'e4 e6 d4 d5 exd5 exd5 Nf3 Nf6 Bd3 Bd6 O-O O-O',
          ['Equal and open. Develop as fast as White does.', 'وضع متعادل ومفتوح. طوّر بسرعة تطوير الأبيض نفسها.']],
      ]],
    ['caro-kann', ['Caro-Kann Defence', 'دفاع كارو-كان'],
      ['As solid as the French, but the bishop gets out before the door closes.', 'متين مثل الفرنسي، لكن الفيل يخرج قبل أن يُغلق الباب.'], [
        [['Classical Variation', 'التفريع الكلاسيكي'], 'e4 c6 d4 d5 Nc3 dxe4 Nxe4 Bf5 Ng3 Bg6 h4 h6 Nf3 Nd7 h5 Bh7 Bd3 Bxd3 Qxd3 e6',
          ['Trade the light bishops and nothing in your camp is weak.', 'بادل فيلي المربعات البيضاء، فلا يبقى ضعف في معسكرك.']],
        [['Advance Variation', 'تفريع التقدم'], 'e4 c6 d4 d5 e5 Bf5 Nf3 e6 Be2 c5',
          ['The bishop is out, so c5 can hit the centre.', 'خرج الفيل، فتستطيع c5 أن تضرب المركز.']],
        [['Exchange Variation', 'تفريع التبادل'], 'e4 c6 d4 d5 exd5 cxd5 Bd3 Nc6 c3 Nf6 Bf4 Bg4',
          ['Here too the bishop gets out first.', 'هنا أيضًا يخرج الفيل أولًا.']],
        [['Panov Attack', 'هجوم بانوف'], 'e4 c6 d4 d5 exd5 cxd5 c4 Nf6 Nc3 e6 Nf3 Be7',
          ['White will have a lone pawn on d4. Block it, then attack it.', 'سيكون للأبيض بيدق معزول على d4. أوقفه ثم هاجمه.']],
      ]],
    ['petrov', ['Petrov’s Defence', 'دفاع بتروف'],
      ['Instead of guarding e5, attack e4. The position soon becomes even.', 'بدل حماية e5، هاجم e4. سرعان ما يتعادل الوضع.'], [
        [['Classical Attack', 'الهجوم الكلاسيكي'], 'e4 e5 Nf3 Nf6 Nxe5 d6 Nf3 Nxe4 d4 d5 Bd3 Nc6 O-O Be7',
          ['First d6, and only then take on e4. Taking at once costs material after Qe2.', 'العب d6 أولًا ثم خذ على e4. الأخذ فورًا يخسر قطعًا أو بيدقًا بعد Qe2.']],
        [['Modern Attack', 'الهجوم الحديث'], 'e4 e5 Nf3 Nf6 d4 Nxe4 Bd3 d5 Nxe5 Nd7',
          ['Challenge the knight on e5 before it settles.', 'تحدَّ الحصان على e5 قبل أن يستقر.']],
        [['Nimzowitsch Attack', 'هجوم نيمزوفيتش'], 'e4 e5 Nf3 Nf6 Nxe5 d6 Nf3 Nxe4 Nc3 Nxc3 dxc3 Be7',
          ['White castles long and attacks. Develop soundly and hit back in the centre.', 'يبيّت الأبيض تبييتًا طويلًا ويهاجم. طوّر جيدًا ورد في المركز.']],
      ]],
    ['scandinavian', ['Scandinavian Defence', 'الدفاع الإسكندنافي'],
      ['Black decides the centre on move one, so there is little to learn.', 'يحسم الأسود المركز من النقلة الأولى، فلا يوجد الكثير لتحفظه.'], [
        [['Main line', 'الخط الرئيسي'], 'e4 d5 exd5 Qxd5 Nc3 Qa5 d4 Nf6 Nf3 c6 Bc4 Bf5',
          ['c6 leaves the queen a way home, and the bishop comes out.', 'تترك c6 للوزير طريق عودة، ويخرج الفيل.']],
        [['Queen to d6', 'الوزير إلى d6'], 'e4 d5 exd5 Qxd5 Nc3 Qd6 d4 Nf6 Nf3 c6',
          ['c6 keeps the knight off b5 and d5, and gives the queen a way back to c7.', 'تمنع c6 الحصان من b5 وd5، وتترك للوزير طريق عودة إلى c7.']],
      ]],
    ['pirc', ['Pirc Defence', 'دفاع بيرتس'],
      ['Give up the centre for now, castle, and strike at it later.', 'تخلَّ عن المركز الآن، وبيّت، ثم اضربه لاحقًا.'], [
        [['Classical Variation', 'التفريع الكلاسيكي'], 'e4 d6 d4 Nf6 Nc3 g6 Nf3 Bg7 Be2 O-O O-O Bg4',
          ['Trade the bishop for the knight that supports d4.', 'بادل الفيل بالحصان الذي يدعم d4.']],
        [['Austrian Attack', 'الهجوم النمساوي'], 'e4 d6 d4 Nf6 Nc3 g6 f4 Bg7 Nf3 c5',
          ['Three pawns look strong, so hit them at once.', 'تبدو البيادق الثلاثة قوية، فاضربها فورًا.']],
      ]],
    ['alekhine', ['Alekhine’s Defence', 'دفاع أليخين'],
      ['The knight teases the white pawns forward, and then they need defending.', 'يستدرج الحصان البيادق البيضاء إلى الأمام، ثم تحتاج إلى حماية.'], [
        [['Modern Variation', 'التفريع الحديث'], 'e4 Nf6 e5 Nd5 d4 d6 Nf3 Bg4 Be2 e6',
          ['Pin the knight that holds e5.', 'قيّد الحصان الذي يحمي e5.']],
        [['Four Pawns Attack', 'هجوم البيادق الأربعة'], 'e4 Nf6 e5 Nd5 d4 d6 c4 Nb6 f4 dxe5 fxe5 Nc6 Be3 Bf5',
          ['White has gone far. Every piece you bring out attacks something.', 'تقدم الأبيض كثيرًا، وكل قطعة تخرجها تهاجم شيئًا.']],
      ]],
  ]),
  group('b', ['Black against 1.d4', 'الأسود ضد 1.d4'], [
    ['queens-gambit-declined', ['Queen’s Gambit Declined', 'جامبيت الوزير المرفوض'],
      ['Hold d5 with a pawn, castle, and free yourself step by step.', 'احمِ d5 ببيدق، وبيّت، ثم حرر نفسك خطوة بخطوة.'], [
        [['Tartakower Defence', 'دفاع تارتاكوفر'], 'd4 d5 c4 e6 Nc3 Nf6 Bg5 Be7 e3 O-O Nf3 h6 Bh4 b6',
          ['The problem bishop goes to b7.', 'يذهب الفيل المحبوس إلى b7.']],
        [['Exchange Variation', 'تفريع التبادل'], 'd4 d5 c4 e6 Nc3 Nf6 cxd5 exd5 Bg5 c6 e3 Be7 Bd3 O-O',
          ['The bishop on c8 is free. Your play is on the king’s side and on e4.', 'الفيل على c8 حر. لعبك في جناح الملك وعلى المربع e4.']],
        [['Against the London', 'ضد نظام لندن'], 'd4 d5 Bf4 Nf6 e3 c5 c3 Nc6 Nd2 e6 Ngf3 Bd6',
          ['Offer to trade the bishop on which the whole system rests.', 'اعرض تبادل الفيل الذي يقوم عليه النظام كله.']],
      ]],
    ['slav', ['Slav Defence', 'الدفاع السلافي'],
      ['The c-pawn guards d5, so the bishop on c8 stays free.', 'يحمي بيدق c المربع d5، فيبقى الفيل على c8 حرًا.'], [
        [['Main line', 'الخط الرئيسي'], 'd4 d5 c4 c6 Nf3 Nf6 Nc3 dxc4 a4 Bf5 e3 e6 Bxc4 Bb4',
          ['White spent a move on a4, and the hole on b4 is yours.', 'أنفق الأبيض نقلة على a4، والثغرة على b4 لك.']],
        [['Semi-Slav: Meran', 'شبه السلافي: ميران'], 'd4 d5 c4 c6 Nf3 Nf6 Nc3 e6 e3 Nbd7 Bd3 dxc4 Bxc4 b5',
          ['Wait until the bishop has moved, then take and gain time with b5.', 'انتظر حتى يتحرك الفيل، ثم خذ واكسب وقتًا مع b5.']],
        [['Exchange Variation', 'تفريع التبادل'], 'd4 d5 c4 c6 cxd5 cxd5 Nc3 Nf6 Nf3 Nc6 Bf4 Bf5',
          ['Symmetrical and calm. Copy only what is safe.', 'وضع متماثل وهادئ. قلّد فقط ما هو آمن.']],
      ]],
    ['nimzo-indian', ['Nimzo-Indian Defence', 'الدفاع النيمزو-هندي'],
      ['The bishop pins the knight that wants e4, and may double White’s pawns.', 'يقيّد الفيل الحصان الذي يريد e4، وقد يضاعف بيادق الأبيض.'], [
        [['Rubinstein System', 'نظام روبنشتاين'], 'd4 Nf6 c4 e6 Nc3 Bb4 e3 O-O Bd3 d5 Nf3 c5',
          ['Both centre breaks at once.', 'كسران في المركز معًا.']],
        [['Classical Variation', 'التفريع الكلاسيكي'], 'd4 Nf6 c4 e6 Nc3 Bb4 Qc2 O-O a3 Bxc3+ Qxc3 b6',
          ['White has the two bishops. You are ahead in development, and e4 is under control.', 'للأبيض الفيلان، وأنت متقدم في التطوير وتسيطر على e4.']],
      ]],
    ['queens-indian', ['Queen’s Indian Defence', 'الدفاع الهندي الوزيري'],
      ['The answer to 3.Nf3: the bishop fights for e4 from the side.', 'الرد على 3.Nf3: يصارع الفيل على e4 من الجانب.'], [
        [['With …Ba6', 'مع …Ba6'], 'd4 Nf6 c4 e6 Nf3 b6 g3 Ba6 b3 Bb4+ Bd2 Be7',
          ['Attack c4, then lure the white bishop to a poor square with a check.', 'هاجم c4، ثم استدرج الفيل الأبيض إلى مربع سيئ بكش.']],
        [['With …Bb7', 'مع …Bb7'], 'd4 Nf6 c4 e6 Nf3 b6 g3 Bb7 Bg2 Be7 O-O O-O Nc3 Ne4',
          ['Occupy e4 before White gets there.', 'احتل e4 قبل أن يصل إليها الأبيض.']],
      ]],
    ['kings-indian', ['King’s Indian Defence', 'الدفاع الهندي الملكي'],
      ['White gets the centre, you get the attack on the king.', 'للأبيض المركز، ولك الهجوم على الملك.'], [
        [['Classical Variation', 'التفريع الكلاسيكي'], 'd4 Nf6 c4 g6 Nc3 Bg7 e4 d6 Nf3 O-O Be2 e5 O-O Nc6 d5 Ne7',
          ['Move the knight from f6, then f5, f4 and g5 roll forward.', 'حرّك الحصان من f6، ثم تتقدم f5 وf4 وg5.']],
        [['Sämisch Variation', 'تفريع زيمش'], 'd4 Nf6 c4 g6 Nc3 Bg7 e4 d6 f3 O-O Be3 e5 d5 Nh5',
          ['The knight makes way for the f-pawn.', 'يفسح الحصان الطريق لبيدق f.']],
        [['Fianchetto Variation', 'تفريع الفيانكيتو'], 'd4 Nf6 c4 g6 Nf3 Bg7 g3 O-O Bg2 d6 O-O Nbd7 Nc3 e5',
          ['The white king is safe here, so play in the centre.', 'الملك الأبيض آمن هنا، فالعب في المركز.']],
      ]],
    ['grunfeld', ['Grünfeld Defence', 'دفاع غرونفيلد'],
      ['Let White build a big centre, then shoot at it with the bishop and the c-pawn.', 'دع الأبيض يبني مركزًا كبيرًا، ثم اضربه بالفيل وبيدق c.'], [
        [['Exchange Variation', 'تفريع التبادل'], 'd4 Nf6 c4 g6 Nc3 d5 cxd5 Nxd5 e4 Nxc3 bxc3 Bg7 Nf3 c5',
          ['c5 and later Nc6 and Bg4 all press on d4.', 'تضغط c5 ثم Nc6 وBg4 كلها على d4.']],
        [['Russian Variation', 'التفريع الروسي'], 'd4 Nf6 c4 g6 Nc3 d5 Nf3 Bg7 Qb3 dxc4 Qxc4 O-O e4 a6',
          ['The queen is out early. Gain time on it with b5.', 'خرج الوزير مبكرًا. اكسب وقتًا عليه مع b5.']],
      ]],
    ['dutch', ['Dutch Defence', 'الدفاع الهولندي'],
      ['The f-pawn takes e4 from White and points at the king.', 'يحرم بيدق f الأبيض من e4 ويتجه نحو الملك.'], [
        [['Leningrad Variation', 'تفريع لينينغراد'], 'd4 f5 g3 Nf6 Bg2 g6 Nf3 Bg7 O-O O-O c4 d6',
          ['A King’s Indian with the f-pawn already forward. Aim for e5.', 'هندي ملكي مع بيدق f متقدم. اسعَ إلى e5.']],
        [['Stonewall', 'الجدار الحجري'], 'd4 f5 c4 Nf6 g3 e6 Bg2 d5 Nf3 c6 O-O Bd6',
          ['A wall on light squares. The knight goes to e4.', 'جدار على المربعات البيضاء، ويذهب الحصان إلى e4.']],
      ]],
    ['benoni', ['Benoni and Benko', 'بينوني وبينكو'],
      ['Make the game unbalanced from the start, with play on the queen’s side.', 'اجعل المباراة غير متوازنة من البداية، مع لعب في جناح الوزير.'], [
        [['Modern Benoni', 'بينوني الحديث'], 'd4 Nf6 c4 c5 d5 e6 Nc3 exd5 cxd5 d6 e4 g6 Nf3 Bg7',
          ['Your majority on the queen’s side runs, and the bishop on g7 supports it.', 'تنطلق أغلبيتك في جناح الوزير، ويدعمها الفيل على g7.']],
        [['Benko Gambit', 'جامبيت بينكو'], 'd4 Nf6 c4 c5 d5 b5 cxb5 a6 bxa6 g6 Nc3 Bxa6',
          ['A pawn for two open files, on which your rooks press all game.', 'بيدق مقابل عمودين مفتوحين يضغط عليهما رخّاك طوال المباراة.']],
      ]],
  ]),
];

export const OPENINGS: readonly Opening[] = OPENING_GROUPS.flatMap(({ openings }) => openings);
