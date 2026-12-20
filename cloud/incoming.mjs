// The fragment is untrusted. Only display text, never a caller-provided URL or ID.
export function parseBook(hash){
  if(!hash.startsWith('#book?')||hash.length>4000)return null;
  const query=new URLSearchParams(hash.slice(6));
  const title=(query.get('title')||'').trim();
  const author=(query.get('author')||'').trim();
  if(!title||title.length>100||author.length>200||/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(title+author))return null;
  return {title,author};
}
function key(s){
  return s.normalize('NFKC').toLowerCase().replace(/^[📕📘📗📙📚📖]+/u,'').replace(/[\s「」『』【】・]/g,'');
}
export function candidates(title,books){
  const t=key(title);
  const result={exact:[],related:[]};
  for(const b of books){
    const k=key(b.name);
    if(t&&k===t)result.exact.push(b);
    else if(Math.min(t.length,k.length)>=3&&(k.includes(t)||t.includes(k)))result.related.push(b);
  }
  return result;
}
