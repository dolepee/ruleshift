// The fixed destination preserves paths without accepting user-supplied hosts.
export const RELEASE_ORIGIN='https://ruleshift.dolepee.com';
export const RELEASE_HOST=new URL(RELEASE_ORIGIN).hostname;
export function canonicalRedirect(request){
  const original=new URL(request.url), target=new URL(RELEASE_ORIGIN);
  target.pathname=original.pathname;
  target.search=original.search;
  if(request.method==='GET'||request.method==='HEAD')return Response.redirect(target,308);
  return Response.json({ok:false,code:'CANONICAL_HOST_REQUIRED',url:target.href},{status:421,headers:{'cache-control':'no-store'}});
}
