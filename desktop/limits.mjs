// Text limits are JS UTF-16 units. Transport limits apply to serialized UTF-8,
// including escaping, identity and routing metadata. No partial messages.
export const MAIN=16_000, HELPER=8_000, WIRE=96*1024;
export const fits=(s,max=MAIN)=>typeof s==='string'&&s.length<=max&&s.isWellFormed();
export async function readRequest(stream,limit=WIRE){
  let bytes=0;
  const chunks=[];
  for await(const chunk of stream){
    bytes+=chunk.length;
    if(bytes>limit)throw Error('TOO_LARGE');
    chunks.push(chunk);
  }
  // Do not decode individual chunks: a character may straddle a pipe read.
  try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)))}
  catch{throw Error('INVALID_JSON')}
}
