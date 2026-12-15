// Original exercises. Every answer is checked against the local rules engine.
export const lessons = [
  ['Central space','السيطرة على المركز','Play the king pawn two squares to open the bishop and queen.','حرّك بيدق الملك مربعين لفتح طريق الفيل والوزير.','start','e2e4'],
  ['Development','تطوير القطع','Develop the kingside knight to attack e5.','انشر حصان جناح الملك لمهاجمة بيدق e5.','rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq e6 0 2','g1f3'],
  ['Castling','التبييت','Castle kingside. The king moves two squares and the rook crosses it.','بيّت ناحية الملك. حرّك الملك مربعين والرخ هيعدّي للناحية التانية.','4k3/8/8/8/8/8/8/4K2R w K - 0 1','e1g1'],
  ['En passant','الأخذ بالتجاوز','Black just played d7–d5. Capture as if it had stopped on d6.','الأسود لعب d7–d5 حالًا. خُد البيدق كأنه وقف على d6.','4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 2','e5d6'],
  ['Promotion','الترقية','Promote to a queen with check.','رقِّ البيدق لوزير مع كش.','7k/P7/8/8/8/8/8/5K2 w - - 0 1','a7a8q'],
  ['Knight fork','شوكة الحصان','Give check with the knight while attacking the rook on a8.','اعمل كش بالحصان وهاجم رخ a8 في نفس الوقت.','r3k3/8/8/1N6/8/8/8/4K3 w - - 0 1','b5c7'],
  ['Back rank','الصف الأخير','The pawns block the king. Deliver mate with your rook.','البيادق مانعة الملك من الهروب. اعمل مات بالرخ.','6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1','d1d8'],
  ['Black to move','دور الأسود','Deliver back-rank mate from the other side.','العب بالأسود واعمل مات على الصف الأخير.','3r2k1/5ppp/8/8/8/8/5PPP/6K1 b - - 0 1','d8d1'],
] as const;
