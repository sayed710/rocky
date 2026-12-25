/**
 * An arrow in the board's 800×800 drawing space, from the edge of one square's piece to the centre of another square.
 * `x`/`y` is the centre it leaves and `dx`/`dy` the way it goes. A knight's arrow turns the corner like the knight.
 */
export function boardArrow(x:number,y:number,dx:number,dy:number):{transform:string;d:string} {
  const knight=Math.abs(dx*dy)===20000;
  const alongX=Math.abs(dx)>Math.abs(dy);
  const angle=knight?Math.atan2(alongX?0:dy,alongX?dx:0):Math.atan2(dy,dx);
  const transform=`translate(${x} ${y}) rotate(${angle*180/Math.PI})`;
  if(!knight){
    const length=Math.hypot(dx,dy);
    return {transform,d:`M36 -11 H${length-36} V-26 L${length} 0 L${length-36} 26 V11 H36 Z`};
  }
  const side=(alongX?dx*dy:-dx*dy)>0?1:-1;
  return {transform,d:`M36 ${-11*side} H211 V${64*side} H226 L200 ${100*side} L174 ${64*side} H189 V${11*side} H36 Z`};
}
