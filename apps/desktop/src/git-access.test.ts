import {expect,it} from 'vitest';
import {alternateRemote,gitAccess} from './git-access';

it('recognizes SSH system configuration, aliases, ports and local paths',()=>{
 for(const value of ['git@work:group/repo.git','work:group/repo.git','ssh://git@work:2222/group/project.git'])expect(gitAccess(value)).toBe('ssh');
 for(const value of ['/tmp/project','C:\\Users\\name\\repo','file:///tmp/example'])expect(gitAccess(value)).toBe('other');
 expect(gitAccess('https://git.example:8443/company/team/project')).toBe('https');
 expect(gitAccess('http://git.example/project')).toBe('http');
 for(const value of ['https://user:secret@github.com/group/project','ssh://git:secret@host/repo','https://group/repo?token=x'])expect(gitAccess(value)).toBe('unsafe');
});

it('offers explicit draft changes only for conventional public project URLs',()=>{
 for(const project of ['github.com/team/repo.git','gitlab.com/team/subgroup/repo.git']){
  const https='https://'+project;
  const ssh='git@'+project.replace('/',':');
  expect(alternateRemote(https)).toBe(ssh);
  expect(alternateRemote(ssh)).toBe(https);
  expect(alternateRemote('ssh://git@'+project)).toBe(https);
 }
 for(const value of ['https://github.com.not.example/team/project','https://user@github.com/team/project','https://github.com/a/../b','git@alias:a/b','ssh://git@gitlab.com:2222/a/b','https://gitlab.com/a/%2e%2e/b','https://github.com/a/b?x','https://github.com/a/b\n','https://company.example/prefix/team/project'])expect(alternateRemote(value)).toBeUndefined();
});
