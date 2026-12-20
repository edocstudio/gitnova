// Display only. Native Git resolves rewrites and decides which credentials are eligible.
export function gitAccess(value:string){
 const url=value.trim();
 if(!url)return 'empty';
 if(/^https?:\/\//i.test(url)){
  if(/^https?:\/\/[^/]*@/i.test(url)||/[?#]/.test(url))return 'unsafe';
  return /^https:/i.test(url)?'https':'http';
 }
 if(/^ssh:\/\//i.test(url))return /^ssh:\/\/[^/]*:[^/]*@/i.test(url)||/[?#]/.test(url)?'unsafe':'ssh';
 if(!url.includes('://')&&!/^[A-Za-z]:[\\/]/.test(url)&&/^(?:[\w.-]+@)?[\w.-]+:\S+$/.test(url))return 'ssh';
 return 'other';
}

// Convert only explicit standard public addresses. Enterprise aliases, ports,
// prefixes and paths need an exact URL from the provider.
export function alternateRemote(url:string):string|undefined{
 if(/[\s?#]/.test(url))return;
 const https=/^https:\/\/(github\.com|gitlab\.com)\/(.+)$/.exec(url);
 const match=https??/^git@(github\.com|gitlab\.com):(.+)$/.exec(url)??/^ssh:\/\/git@(github\.com|gitlab\.com)\/(.+)$/.exec(url);
 if(!match)return;
 const [,host,path]=match;
 const parts=path.split('/');
 if(parts.length<2||(host==='github.com'&&parts.length!==2)||
   parts.some(part=>!/^[\w.][\w.-]*$/.test(part)||part==='.'||part==='..'))return;
 return https?'git@'+host+':'+path:'https://'+host+'/'+path;
}
