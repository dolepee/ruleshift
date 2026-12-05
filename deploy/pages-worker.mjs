// Cloudflare Pages front end. The bound Worker owns the existing AI allowance.
import { RELEASE_HOST, canonicalRedirect } from '../src/api/release-host.mjs';
export default {
  async fetch(request,env){
    const url=new URL(request.url);
    if(url.hostname!==RELEASE_HOST)return canonicalRedirect(request);
    if(url.pathname==='/api/analyze'){
      if(!env.RULESHIFT_ANALYZER)return Response.json({ok:false,code:'PROVIDER_DISABLED'},{status:503,headers:{'cache-control':'no-store'}});
      return env.RULESHIFT_ANALYZER.fetch(request);
    }
    if(url.pathname.startsWith('/api/'))return new Response('Not found',{status:404});
    return env.ASSETS.fetch(request);
  },
};
