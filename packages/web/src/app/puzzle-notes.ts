// Explain a theme after the attempt without disclosing the tactic before the first move.
import { motifs, type Theme } from './puzzle-library.js';

const ideas: Record<Theme, [string,string]> = {
  operaMate:['رخ أو وزير يعطي المات من الصف الأخير وهو ملاصق للملك، وفيل بعيد يحميه. سُمّي على مباراة مورفي في الأوبرا.','A rook or queen mates on the last rank right beside the king, protected by a bishop from afar. Named after Morphy’s game at the opera.'],
  morphysMate:['رخ يقفل العمود المجاور للملك، وبيدقه يحبسه في الزاوية، والفيل يكمل المات.','A rook shuts the file beside the king, its own pawn holds it in the corner, and the bishop completes the mate.'],
  arabianMate:['رخ ملاصق للملك في الزاوية، وحصان واحد يحمي الرخ ويمنع الهروب معًا. من أقدم أشكال المات المعروفة.','A rook stands next to the king in the corner, and one knight both protects it and guards the way out. One of the oldest patterns known.'],
  anastasiaMate:['الحصان يمنع مربعي الهروب، وبيدق الملك يسد الثالث، والرخ أو الوزير يعطي المات على طرف الرقعة.','The knight takes two flight squares, the king’s own pawn blocks a third, and a rook or queen mates along the edge of the board.'],
  pillsburysMate:['الرخ يعطي الكش، والفيل يحرس المربع الوحيد الذي يستطيع الملك الهروب إليه.','The rook gives check while the bishop guards the only square the king could run to.'],
  epauletteMate:['قطعتا الخصم على جانبي ملكه كالكتفين، فتسدان طريقه عندما يقف الوزير أمامه.','The king’s own pieces stand on both sides of it like epaulettes, so a check from the front is mate.'],
  swallowstailMate:['الوزير ملاصق للملك وجهًا لوجه ومحمي، وقطع الملك نفسه تسد المربعين المائلين خلفه.','The queen faces the king from the next square, protected, and the king’s own pieces fill the two squares diagonally behind it.'],
  dovetailMate:['الوزير يلاصق الملك بشكل مائل. المربعان اللذان لا يراهما الوزير تسدهما قطع الملك نفسه.','The queen touches the king diagonally. The two squares she does not see are filled by the king’s own pieces.'],
  hookMate:['رخ وحصان وبيدق يحمي بعضها بعضًا كالسلسلة، والرخ ملاصق للملك.','Rook, knight and pawn protect one another in a chain, with the rook right beside the king.'],
  cornerMate:['قطعة ثقيلة تقفل العمود المجاور للزاوية، والحصان يعطي المات للملك المحبوس.','A heavy piece shuts the line next to the corner, and a knight mates the king locked in it.'],
  bodenMate:['فيلان يتقاطع خطاهما على الملك، وقطعه نفسها تحبسه.','Two bishops cross their diagonals on the king while its own pieces hem it in.'],
  doubleBishopMate:['فيلان على قطرين متجاورين: أحدهما يعطي الكش والآخر يمنع الهروب.','Two bishops on neighbouring diagonals: one gives check and the other takes the way out.'],
  balestraMate:['الفيل يعطي المات، والوزير من بعيد يحرس بقية مربعات الهروب.','The bishop gives mate while the queen guards the other flight squares from a distance.'],
  blindSwineMate:['رخّان يدخلان الصف السابع معًا، فلا يبقى للملك إلا الصف الأخير.','Two rooks break into the seventh rank together and leave the king nothing but the last one.'],
  killBoxMate:['الرخ ملاصق للملك والوزير يحميه من مسافة مربع، فيحبسان الملك داخل صندوق من تسعة مربعات.','The rook is next to the king and the queen protects it from two squares away, boxing the king into three squares by three.'],
  triangleMate:['الوزير والرخ والملك يشكلون مثلثًا صغيرًا، والمهاجمان يغلقان معًا كل المخارج.','Queen, rook and king form a small triangle, and between them the two attackers cover every way out.'],
  vukovicMate:['الرخ يلاصق الملك على طرف الرقعة وهو محمي، والحصان يحرس المربعين الباقيين.','A protected rook stands next to the king at the edge, and the knight guards the two squares that are left.'],
  mateIn1:['راجع كل كش. هل يستطيع الملك الهرب، أو الخصم أخذ القطعة أو صد الكش؟','Check every check. Can the king escape, the attacker be captured, or the check be blocked?'],
  mateIn2:['احسب أقوى رد للخصم قبل أن تختار النقلة الأولى. يجب أن تبقى لديك نقلة مات.','Calculate the strongest defense before choosing your first move. You still need a mating finish.'],
  mateIn3:['ابدأ من شبكة المات التي تريد الوصول إليها، واحسب كيف تمنع كل مخرج.','Work back from the mating net and account for every flight square.'],
  backRankMate:['قد تحبس البيادقُ الملكَ الذي تحميه. راقب من يحرس الصف الأخير.','The king’s own pawns may trap it. Identify the defender of the back rank.'],
  smotheredMate:['يستطيع الحصان إعطاء كش دون أن يفتح طريق هروب للملك المحاصر بقطعه.','A knight can check over a wall of pieces that traps the enemy king.'],
  fork:['ابحث عن مربع تهاجم منه هدفين معًا. إن كان أحدهما الملك فعلى الخصم أن يرد على الكش أولًا.','Find a square that attacks two targets. A check takes priority over saving the other piece.'],
  pin:['انظر إلى القطعة خلف المدافع. إن كانت الملك فلن يستطيع المدافع مغادرة خط التثبيت.','Look behind the defender. If the king is behind it, moving off the line is illegal.'],
  skewer:['هاجم الهدف الأغلى في مقدمة الخط. عندما يتحرك تنكشف القطعة التي خلفه.','Attack the more valuable target in front. When it moves, the piece behind is exposed.'],
  discoveredAttack:['عندما تحرك القطعة الأمامية، تتبّع خط الهجوم الذي انفتح للقطعة التي خلفها.','Trace the line revealed when the front piece moves. The hidden attacker may be the real threat.'],
  discoveredCheck:['القطعة التي تتحرك تفتح كشًا لما خلفها، فهي حرة أن تأخذ أو تهدد ما تشاء.','The piece that moves uncovers a check from the one behind it, so it is free to take or threaten anything.'],
  doubleCheck:['عندما تعطي قطعتان كشًا معًا، يجب أن يتحرك الملك نفسه.','A double check forces the king itself to move.'],
  trappedPiece:['ابحث عن قطعة لم يبقَ لها مربع آمن، ثم هاجمها بأقل قطعة قيمة عندك.','Look for a piece with no safe square left, then attack it with your least valuable one.'],
  capturingDefender:['قبل أن تأخذ الهدف، خذ القطعة التي تحميه.','Before you take the target, take the piece that protects it.'],
  interference:['ضع قطعة بين المدافع وما يحميه، فتقطع الخط بينهما.','Put a piece between a defender and what it protects, and the line between them is cut.'],
  xRayAttack:['القطعة تعمل من خلال قطعة أخرى تقف في طريقها. احسب ما يحدث بعد التبادل.','A piece works through another one that stands in its way. Count what happens after the exchange.'],
  zugzwang:['الخصم مضطر أن يلعب، وكل نقلة تفسد موقفه. أحيانًا يكفي أن تنتظر.','Your opponent must move, and every move spoils the position. Sometimes it is enough to wait.'],
  enPassant:['لا تنسَ الأخذ بالمرور: قد يفتح خطًا أو يعطي كشًا لا يتوقعه أحد.','Do not forget en passant. It can open a line or give a check that nobody expects.'],
  attackingF2F7:['المربع \u2066f2\u2069 أو \u2066f7\u2069 لا يحميه في البداية إلا الملك. عدّ من يهاجمه.','At the start only the king protects f2 or f7. Count who attacks it.'],
  exposedKing:['ملك بلا بيادق أمامه يخسر أمام الكش المتتالي. ابحث عن النقلات التي تلاحقه.','A king without its pawns cannot stand a run of checks. Look for the moves that chase it.'],
  bishopEndgame:['انتبه إلى لون مربعات الفيل: ضع بيادقك على اللون الآخر وهاجم بيادق الخصم على لونه.','Mind the colour of the bishop: keep your pawns on the other one and attack the pawns on its own.'],
  knightEndgame:['الحصان بطيء أمام بيدق مبتعد على الطرف. احسب الشوكات قبل أي نقلة ملك.','A knight is slow against a pawn far out on the edge. Count the forks before any king move.'],
  queenEndgame:['ابحث عن الكش الذي يكسب وقتًا، واحذر الكش المتكرر والتعادل بالخنق.','Look for checks that win time, and beware of perpetual check and stalemate.'],
  deflection:['حدّد المدافع عن المربع المهم وفكّر كيف تجبره على تركه.','Identify the defender of the critical square and force it away.'],
  attraction:['الجذب يجبر قطعة الخصم على الذهاب إلى مربع يتيح لك تكتيكًا جديدًا.','Lure the opposing piece onto a square where a new tactic works.'],
  clearance:['أحيانًا تكون قطعتك هي التي تسد الطريق. أخلِ الخط أو المربع لقطعة أخرى.','One of your own pieces can stand in the way. Clear the line or square for another piece.'],
  intermezzo:['قبل أن تسترد القطعة تلقائيًا، ابحث عن كش أو تهديد لا بد للخصم من الرد عليه.','Before recapturing automatically, look for a forcing check or threat.'],
  sacrifice:['احسب حتى تنتهي النقلات الإجبارية، ثم قيّم ما كسبته مقابل التضحية.','Calculate to the end of the forcing sequence before assessing the compensation.'],
  hangingPiece:['عدّ المهاجمين والمدافعين، وتحقّق إن كان أحد المدافعين مثبتًا أو مشغولًا بمهمة أخرى.','Count attacks and defenses. Check whether a defender is pinned or overloaded.'],
  defensiveMove:['حدّد تهديد الخصم أولًا. هل يمكنك منعه وصنع تهديد مضاد في الوقت نفسه؟','Name the threat first. Can you stop it and make a counterthreat at the same time?'],
  promotion:['احسب الترقية لكل قطعة، خصوصًا إن كانت الترقية إلى حصان تعطي كشًا أو تمنع التعادل.','Compare all promotions. A knight may check immediately or avoid stalemate.'],
  quietMove:['قد تمنع النقلة الهادئة الهروب أو تجهّز تهديدًا أقوى من الكش المباشر.','A quiet move can take away a flight square or create a stronger threat than an immediate check.'],
  kingsideAttack:['عدّ القطع التي تستطيع المشاركة في الهجوم حول الملك وقارنها بالمدافعين.','Count the attackers that can reach the king and compare them with the defenders.'],
  opening:['راقب القطع التي لم تتطور بعد والملك الباقي في المركز.','Look for undeveloped pieces and a king still in the center.'],
  middlegame:['راجع الكش والأخذ والتهديدات للطرفين قبل أن تختار خطتك.','Compare checks, captures and threats for both sides before choosing a plan.'],
  endgame:['مع قلة القطع، احسب دور الملك النشط وسباق البيادق.','With fewer pieces left, account for king activity and pawn races.'],
  rookEndgame:['قارن بين نشاط الرخ وحماية البيادق. قد يكسب الكش من بعيد وقتًا مهمًا.','Balance rook activity against pawn defense. Checks from a distance can gain vital time.'],
  pawnEndgame:['عدّ النقلات حتى الترقية، وراجع المقابلة ومربعات دخول الملك.','Count moves to promotion and check the opposition and king entry squares.'],
};
export const themeIdea = (theme:Theme,arabic:boolean):string => ideas[theme][arabic?0:1];
export function puzzleNote(tags:string,arabic:boolean,topic?:string){
  const names=tags.split(' ');
  const motif=motifs.find(([key])=>key===topic) ??
    motifs.find(([key])=>names.includes(key)&&key!=='endgame') ??
    motifs.find(([key])=>names.includes(key));
  if(!motif)return '';
  return motif[arabic?1:2]+' · '+ideas[motif[0]][arabic?0:1];
}
