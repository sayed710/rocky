// Explain a theme after the attempt without disclosing the tactic before the first move.
import { motifs } from './puzzle-library.js';

const ideas: Record<typeof motifs[number][0], [string,string]> = {
  mateIn1:['راجع كل كش. هل يستطيع الملك الهرب، أو الخصم أخذ القطعة أو صد الكش؟','Check every check. Can the king escape, the attacker be captured, or the check be blocked?'],
  mateIn2:['احسب أقوى رد للخصم قبل أن تختار النقلة الأولى. يجب أن تبقى لديك نقلة مات.','Calculate the strongest defense before choosing your first move. You still need a mating finish.'],
  mateIn3:['ابدأ من شبكة المات التي تريد الوصول إليها، واحسب كيف تمنع كل مخرج.','Work back from the mating net and account for every flight square.'],
  backRankMate:['قد تحبس البيادقُ الملكَ الذي تحميه. راقب من يحرس الصف الأخير.','The king’s own pawns may trap it. Identify the defender of the back rank.'],
  smotheredMate:['يستطيع الحصان إعطاء كش دون أن يفتح طريق هروب للملك المحاصر بقطعه.','A knight can check over a wall of pieces that traps the enemy king.'],
  fork:['ابحث عن مربع تهاجم منه هدفين معًا. إن كان أحدهما الملك فعلى الخصم أن يرد على الكش أولًا.','Find a square that attacks two targets. A check takes priority over saving the other piece.'],
  pin:['انظر إلى القطعة خلف المدافع. إن كانت الملك فلن يستطيع المدافع مغادرة خط التثبيت.','Look behind the defender. If the king is behind it, moving off the line is illegal.'],
  skewer:['هاجم الهدف الأغلى في مقدمة الخط. عندما يتحرك تنكشف القطعة التي خلفه.','Attack the more valuable target in front. When it moves, the piece behind is exposed.'],
  discoveredAttack:['عندما تحرك القطعة الأمامية، تتبّع خط الهجوم الذي انفتح للقطعة التي خلفها.','Trace the line revealed when the front piece moves. The hidden attacker may be the real threat.'],
  doubleCheck:['عندما تعطي قطعتان كشًا معًا، يجب أن يتحرك الملك نفسه.','A double check forces the king itself to move.'],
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
export function puzzleNote(tags:string,arabic:boolean,topic?:string){
  const names=tags.split(' ');
  const motif=motifs.find(([key])=>key===topic) ??
    motifs.find(([key])=>names.includes(key)&&key!=='endgame') ??
    motifs.find(([key])=>names.includes(key));
  if(!motif)return '';
  return motif[arabic?1:2]+' · '+ideas[motif[0]][arabic?0:1];
}
