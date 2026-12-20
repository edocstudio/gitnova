// The browser transport is emulated. Every Git result comes from the real Rust core
// and temporary Git repositories; this does not certify the native webview transport.
import type { Catalog, WorkProgress } from '../src/contracts';
import { test, expect, type Page } from '@playwright/test';
import { execFileSync, execFile, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, chmodSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { promisify } from 'node:util';
const exec = promisify(execFile);
const root = resolve('../..');
const appVersion=JSON.parse(readFileSync(join(root,'apps/desktop/package.json'),'utf8')).version as string;
const bridge = join(root, 'target/debug/examples', process.platform === 'win32' ? 'ui_bridge.exe' : 'ui_bridge');
let folder: string, repository: string, other: string;
// Compare path identity without assuming Git uses Node's separator spelling.
function pathLabel(path: string): RegExp {
  const value=process.platform==='win32'?path.replace(/^\\\\\?\\/,'').replaceAll('\\','/'):path;
  const escaped=value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  return new RegExp(process.platform==='win32'?escaped.replaceAll('/','[/\\\\]'):escaped);
}
const longFile = (version: string) => Array.from({ length: 100 }, (_, i) => `export const entry${i} = "${version}-${i === 0 ? 'very-long-content-'.repeat(90) : 'value'}";`).join('\n') + '\n';
function git(path: string, args: string[]) {
  const options = { encoding: 'utf8' as const, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' } };
  const output = execFileSync('git', ['-C', path, '-c', 'user.name=GitNova Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], options).trim();
  // Command-local -c identity is not inherited by application subprocesses.
  // Give only newly created disposable checkouts a persistent synthetic identity.
  const created = args[0] === 'init' && !args.includes('--bare') ? path : args[0] === 'clone' ? resolve(path, args[args.length - 1]) : null;
  if (created) {
    if (!resolve(created).startsWith(resolve(folder) + (process.platform === 'win32' ? '\\' : '/'))) throw new Error('Fixture configuration escaped temporary root');
    for (const [key, value] of [['user.name','GitNova Test'],['user.email','test@example.invalid'],['commit.gpgsign','false'],['core.autocrlf','false']]) execFileSync('git', ['-C', created, 'config', '--local', key, value], options);
  }
  return output;
}
test.beforeAll(() => {
  folder = realpathSync.native(mkdtempSync(join(tmpdir(), 'gitnova-ui-'))); repository = join(folder, 'project-api'); other = join(folder, 'project-web');
  mkdirSync(join(folder, 'empty-home'));
  // Native Git deliberately discards GIT_* overrides. Put byte-stable checkout
  // policy in this disposable home so native clone/submodule/worktree children
  // agree with fixture creation, without touching the runner or user's config.
  writeFileSync(join(folder, 'empty-home', '.gitconfig'), '[core]\n\tautocrlf = false\n');
  for (const repo of [repository, other]) {
    mkdirSync(repo); git(repo, ['init', '-b', 'main']);
    mkdirSync(join(repo, 'src/auth'), { recursive: true });
    writeFileSync(join(repo, 'README.md'), '# Project\n');
    writeFileSync(join(repo, 'src/auth/long-lines.ts'), longFile('before'));
    writeFileSync(join(repo, 'src/auth/token.ts'), 'export const tokenLifetime = 900;\n\nexport function refreshSession(expired: boolean) {\n  if (expired) return null;\n  return { cached: false };\n}\n');
    git(repo, ['add', '.']); git(repo, ['commit', '-m', 'Create project']);
  }
  git(repository, ['checkout', '-b', 'fix/session-cache']); writeFileSync(join(repository, 'src/auth/token.ts'), 'export const tokenLifetime = 3600;\n\nexport function refreshSession(expired: boolean) {\n  if (expired) {\n    throw new Error(\'Session expired\');\n  }\n  return { cached: true };\n}\n');
  writeFileSync(join(repository, 'src/auth/long-lines.ts'), longFile('after'));
  writeFileSync(join(repository, 'src/auth/cache.ts'), 'export const sessionCache = new Map<string, string>();\n');
  mkdirSync(join(repository, 'tests')); writeFileSync(join(repository, 'tests/auth.test.ts'), '// Regression: expired sessions must preserve the existing cache.\n'); git(repository, ['add', '.']); git(repository, ['commit', '-m', 'Preserve session cache across refresh']);
  git(repository, ['checkout', 'main']); writeFileSync(join(repository, 'config.ts'), 'export const retries = 3;\n'); git(repository, ['add', '.']); git(repository, ['commit', '-m', 'Configure retry policy']); git(repository, ['merge', '--no-ff', 'fix/session-cache', '-m', 'Merge session cache fix', '-m', 'Keep refresh behavior consistent across sessions.\n\n- Reject expired tokens with a clear error\n- Preserve the session cache\n- Add regression coverage']);
  writeFileSync(join(repository, 'pending.txt'), 'Uncommitted work\n');
  execFileSync('cargo', ['build', '-p', 'gitnova-core', '--example', 'ui_bridge'], { cwd: root, stdio: 'pipe' });
});
const pendingCore = new Set<Promise<unknown>>();
let coreQueue: Promise<void> = Promise.resolve();
function runCoreSerially<T>(task: () => Promise<T>): Promise<T> {
  const request = coreQueue.then(task);
  coreQueue = request.then(() => undefined, () => undefined);
  // Track queued requests too, so cleanup never races a later queued Git write.
  pendingCore.add(request);
  void request.then(() => pendingCore.delete(request), () => pendingCore.delete(request));
  return request;
}
test.afterAll(async () => {
  // A timed-out browser assertion must not delete a fixture underneath its Git operation.
  await Promise.allSettled([...pendingCore]);
  rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
async function connectRealCore(page: Page, state: string, observe?: (command: string, args: unknown) => void | Promise<void>, autoFetchSeconds:number|null=0, afterProgress?: (command:string,event:WorkProgress)=>Promise<void>) {
  await page.exposeBinding('gitnovaTestInvoke', async (_source, command: string, args: unknown) => runCoreSerially(async () => {
    await observe?.(command, args);
    // Spawn with an argument array; the JSON request goes through stdin.
    const child = exec(bridge, [state], { maxBuffer: 16 * 1024 * 1024, env: { ...process.env, HOME:join(folder,'empty-home'), USERPROFILE:join(folder,'empty-home'), XDG_CONFIG_HOME:join(folder,'empty-home') } });
    const channel=(args as {onProgress?:string})?.onProgress;const id=channel?.startsWith('__CHANNEL__:') ? Number(channel.split(':')[1]) : null;
    let index=0,buffer='',delivery:Promise<unknown>=Promise.resolve(),lastPhase='',lastTime=0;
    child.child.stderr?.on('data',chunk=>{buffer+=String(chunk);const lines=buffer.split('\n');buffer=lines.pop()!;for(const line of lines){if(!line.startsWith('GITNOVA_PROGRESS:') || id===null)continue;const event=JSON.parse(line.slice('GITNOVA_PROGRESS:'.length));const now=Date.now();if(event.phase===lastPhase && event.completed!==0 && event.completed!==event.total && now-lastTime<100)continue;lastPhase=event.phase;lastTime=now;const message={index:index++,message:event};delivery=delivery.then(async()=>{await page.evaluate(({id,message})=>(window as unknown as {__TAURI_INTERNALS__:{receive:(id:number,data:unknown)=>void}}).__TAURI_INTERNALS__.receive(id,message),{id,message});await afterProgress?.(command,event);}).catch(()=>{});}});
    child.child.stdin!.end(JSON.stringify({ command, args }));
    const { stdout } = await child;await delivery;
    if(id!==null)await page.evaluate(({id,index})=>(window as unknown as {__TAURI_INTERNALS__:{receive:(id:number,data:unknown)=>void}}).__TAURI_INTERNALS__.receive(id,{index,end:true}),{id,index}).catch(()=>{});
    const result = JSON.parse(stdout); if (result.error) return {__gitnovaTestError:result.error}; return result.ok;
  }));
  await page.addInitScript((fetchSeconds:number|null) => {
    // Unrelated suites must never contact fixture hostnames on a timer.
    // Auto-fetch tests explicitly enable their disposable local remote.
    if(fetchSeconds===null)localStorage.removeItem('gitnova.auto-fetch-seconds');else localStorage.setItem('gitnova.auto-fetch-seconds',String(fetchSeconds));
    let sequence=0;const callbacks=new Map<number,(value:unknown)=>void>();
    const nativeEvents=new Map<number,string>();
    const register=({handler,event}:{handler:number;event:string})=>{
      nativeEvents.set(handler,event);
      return handler;
    };
    Object.assign(window, {
      gitnovaDrop:(payload:unknown)=>{
        for(const [id,event] of nativeEvents)if(event==='tauri://drag-drop')callbacks.get(id)?.({event,id,payload});
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__:{unregisterListener:(_name:string,id:number)=>{nativeEvents.delete(id);callbacks.delete(id);}},
      isTauri: true, __TAURI_INTERNALS__: {
      transformCallback:(callback:(value:unknown)=>void)=>{const id=++sequence;callbacks.set(id,callback);return id;},
      unregisterCallback:(id:number)=>callbacks.delete(id),
      receive:(id:number,value:unknown)=>{const event=value as {message?:unknown};if(event.message){const target=window as unknown as {gitnovaProgressEvents?:unknown[]};(target.gitnovaProgressEvents??=[]).push(event.message);}callbacks.get(id)?.(value);},
      invoke: (command: string, args: unknown) => command==='plugin:event|listen'
        ? Promise.resolve(register(args as {handler:number;event:string}))
        : command==='plugin:event|unlisten'?Promise.resolve():(window as unknown as { gitnovaTestInvoke: (c: string, a: unknown) => Promise<unknown> }).gitnovaTestInvoke(command, JSON.parse(JSON.stringify(args??{}))).then(value=>{if(value&&typeof value==='object'&&'__gitnovaTestError' in value)throw value.__gitnovaTestError;return value;})
    } });
  },autoFetchSeconds);
}
async function changeLanguageThroughSettings(page:Page,language:'en'|'th') {
  const pickerWasOpen=await page.locator('.picker-menu').isVisible();
  await page.keyboard.press('Control+,');const dialog=page.locator('dialog.settings-dialog');await expect(dialog).toBeVisible();
  await dialog.locator('#settings-language').selectOption(language);await page.keyboard.press('Escape');await expect(dialog).not.toBeVisible();await expect(page.locator('.settings-trigger')).toBeFocused();
  if(pickerWasOpen){await page.keyboard.press('Control+o');await expect(page.locator('.picker-menu')).toBeVisible();}
}
test('real history, diff, workspace switching and keyboard context', async ({ page }, testInfo) => {
  const state = join(folder, 'state.json');
  await connectRealCore(page, state);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: /Every change/ })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('welcome.png') });
  await page.getByLabel('Add an existing repository').fill(repository);
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(page.getByRole('button', { name: /Merge session cache fix/ })).toBeVisible();
  await expect(page.getByText('1 working tree change')).toBeVisible();
  await page.getByRole('button', { name: /Merge session cache fix/ }).click();
  await expect(page.getByRole('heading', { name: 'Merge session cache fix' })).toBeVisible();
  await page.getByRole('button', { name: /src\/auth\/token.ts/ }).click();
  await expect(page.getByLabel('Commit diff')).toContainText('+export const tokenLifetime = 3600;');
  expect(await page.locator('body').evaluate(node => getComputedStyle(node).fontFamily)).toContain('sans-serif');
  await page.screenshot({ path: testInfo.outputPath('real-git-graph.png') });
  const historyBounds = await page.getByLabel('Commit history', { exact: true }).boundingBox();
  const diffBounds = await page.getByLabel('Commit diff', { exact: true }).boundingBox();
  const inspectorBounds = await page.getByLabel('Selected commit', { exact: true }).boundingBox();
  expect(diffBounds!.y).toBeGreaterThanOrEqual(historyBounds!.y + historyBounds!.height - 1);
  expect(inspectorBounds!.x).toBeGreaterThan(historyBounds!.x);
  await expect(page.getByRole('region', { name: 'Side-by-side patch' })).toContainText('export const tokenLifetime = 900;');
  await page.getByRole('button', { name: 'Unified', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Unified patch' })).toContainText('export const tokenLifetime = 3600;');
  await page.getByRole('button', { name: 'Side by side', exact: true }).click();
  await page.getByRole('button', { name: /src\/auth\/cache.ts/ }).click();
  await expect(page.getByLabel('Commit diff')).toContainText('new Map<string, string>()');
  await page.getByRole('button', { name: /src\/auth\/token.ts/ }).click();
  await page.getByRole('button', { name: 'Collapse diff', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Side-by-side patch' })).toBeHidden();
  await expect(page.locator('.commit-row.selected')).toContainText('Merge session cache fix');
  await page.getByRole('button', { name: 'Expand diff', exact: true }).click();
  await expect(page.locator('.dock-files button[aria-pressed="true"]')).toContainText('src/auth/token.ts');
  const divider = page.getByRole('separator', { name: 'Resize diff area' });
  const initialHeight = await page.locator('.commit-diff-dock').evaluate(node => node.clientHeight);
  await divider.focus(); await page.keyboard.press('ArrowUp');
  await expect.poll(() => page.locator('.commit-diff-dock').evaluate(node => node.clientHeight)).toBeGreaterThan(initialHeight);
  const resizedHeight = await page.locator('.commit-diff-dock').evaluate(node => node.clientHeight);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.getByRole('button', { name: 'Copy SHA', exact: true }).click();
  await expect(page.getByRole('button', { name: 'SHA copied', exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(git(repository, ['rev-parse', 'HEAD']));
  await page.getByRole('button', { name: /Local workspace|My workspace/ }).click();
  await page.getByLabel('Add an existing repository').fill(other);
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(page.locator('.repo-picker')).toContainText('project-web');
  await expect(page.getByRole('button', { name: /Create project/ })).toBeVisible();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+o' : 'Control+o');
  await page.getByRole('button', { name: /project-api.*main/ }).click();
  await expect(page.getByRole('heading', { name: 'Merge session cache fix' })).toBeVisible();
  const merge = page.getByRole('button', { name: /Merge session cache fix/ });
  await merge.focus(); await page.keyboard.press('ArrowDown');
  await expect(page.locator('.commit-row:focus')).toHaveAttribute('aria-pressed', 'true');
  await expect(merge).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(() => page.locator('.commit-diff-dock').evaluate(node => node.clientHeight)).toBe(resizedHeight);
  await expect(page.locator('.commit-row.selected')).toHaveCount(1);
  await expect(page.getByLabel('Selected commit')).toBeVisible();
  await page.setViewportSize({ width: 800, height: 600 });
  await expect(page.getByRole('button', { name: 'Close commit details' })).toBeVisible();
  await page.getByRole('button', { name: 'Close commit details' }).click();
  await expect(page.getByLabel('Selected commit')).toHaveCount(0);
  await page.getByRole('button', { name: 'Show commit details', exact: true }).click();
  await expect(page.getByLabel('Selected commit')).toBeVisible();
  await page.getByRole('button', { name: 'Close commit details' }).click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await expect(page.getByRole('region', { name: 'Side-by-side patch' })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('compact-layout.png') });
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+o' : 'Control+o');
  await page.getByRole('textbox', { name: 'New workspace name' }).fill('Release tools');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page.getByRole('heading', { name: /Every change/ })).toBeVisible();
  await page.getByLabel('Workspace', { exact: true }).selectOption({ label: 'My workspace' });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: /Merge session cache fix/ })).toBeVisible();
  expect(git(repository, ['status', '--porcelain'])).toBe('?? pending.txt');
});
test('browser preview clearly requires the desktop host', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('alert')).toContainText('Open GitNova with npm run tauri dev');
  await expect(page.getByRole('button', { name: 'Open', exact: true })).toBeDisabled();
});

test('stage, unstage, review, commit and external cache invalidation use real Git', async ({ page }, testInfo) => {
  test.setTimeout(90000);
  const repo = join(folder, 'write-fixture');
  git(folder, ['clone', repository, repo]);
  git(repo, ['config', 'user.name', 'GitNova Test']); git(repo, ['config', 'user.email', 'test@example.invalid']); git(repo, ['config', 'commit.gpgsign', 'false']);
  git(repo, ['config', 'core.hooksPath', '.git/gitnova-empty-hooks']); git(repo, ['config', 'core.attributesFile', '.git/gitnova-empty-attributes']);
  writeFileSync(join(repo, 'pending.ts'), 'export const approved = true;\n');
  writeFileSync(join(repo, 'keep.txt'), 'This stays uncommitted.\n');
  await connectRealCore(page, join(folder, 'write-state.json'));
  await page.goto('/');
  await page.getByLabel('Add an existing repository').fill(repo);
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(page.locator('.repo-picker')).toContainText('write-fixture');
  await page.locator('.working-row').click();
  await page.locator('.changed-file').filter({ hasText: 'pending.ts' }).click();
  await expect(page.getByLabel('Working file diff')).toContainText('export const approved = true;');
  await page.getByRole('button', { name: 'Stage file', exact: true }).click();
  await expect(page.getByText('File staged', { exact: true })).toBeVisible();
  await page.locator('.changed-file').filter({ hasText: 'pending.ts' }).click();
  await page.getByRole('button', { name: 'Unstage file', exact: true }).click();
  await expect(page.getByText('File unstaged; working file preserved', { exact: true })).toBeVisible();
  await page.locator('.changed-file').filter({ hasText: 'pending.ts' }).click();
  await page.getByRole('button', { name: 'Stage file', exact: true }).click();
  await expect(page.getByText('File staged', { exact: true })).toBeVisible();
  await page.locator('.changed-file').filter({ hasText: 'pending.ts' }).click();
  await expect(page.getByLabel('Working file diff')).toContainText('export const approved = true;');
  await page.screenshot({ path: testInfo.outputPath('working-changes.png') });
  await page.getByLabel('Summary', { exact: true }).fill('Add approved example');
  await page.getByLabel('Description optional').fill('Keep unrelated work outside this commit.');
  await page.getByRole('button', { name: 'Review commit', exact: true }).click();
  await expect(page.getByLabel('Staged commit preview')).toContainText('export const approved = true;');
  await expect(page.getByLabel('Staged commit preview')).not.toContainText('This stays uncommitted.');
  await page.getByRole('button', { name: 'Commit staged changes', exact: true }).click();
  await expect(page.getByText(/Commit created:/)).toBeVisible();
  expect(git(repo, ['show', 'HEAD:pending.ts'])).toBe('export const approved = true;');
  expect(git(repo, ['log', '-1', '--format=%B'])).toBe('Add approved example\n\nKeep unrelated work outside this commit.');
  expect(git(repo, ['status', '--porcelain'])).toBe('?? keep.txt');
  await expect(page.getByRole('button', { name: /Add approved example/ })).toBeVisible();
  await expect(page.getByLabel('Summary', { exact: true })).toBeEnabled();
  git(repo, ['commit', '--allow-empty', '-m', 'External history refresh']);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByRole('button', { name: /External history refresh/ })).toBeVisible({ timeout: 15000 });
  await page.getByRole('button', { name: /Add approved example/ }).click();
  await expect(page.getByRole('heading', { name: 'Add approved example' })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('refined-git-graph.png') });
});

test('local branch selector previews and switches Git without discarding dirty work', async ({ page }) => {
  test.setTimeout(90000);
  const repo = join(folder, 'branch-fixture'); git(folder, ['clone', repository, repo]);
  git(repo, ['config', 'core.hooksPath', '.git/gitnova-empty-hooks']); git(repo, ['config', 'core.attributesFile', '.git/gitnova-empty-attributes']);
  git(repo, ['branch', 'feature', 'origin/fix/session-cache']);
  await connectRealCore(page, join(folder, 'branch-state.json')); await page.goto('/');
  await page.getByLabel('Add an existing repository').fill(repo); await page.getByRole('button', { name: 'Open', exact: true }).click();
  const switcher = page.getByRole('button', { name: 'Switch branch', exact: true });
  await expect(switcher).toContainText('main'); await switcher.click();
  await page.getByRole('button', { name: 'Select branch feature', exact: true }).click();
  await expect(page.locator('.branch-preview-files')).toContainText('config.ts');
  await page.getByRole('button', { name: 'Switch to feature', exact: true }).click();
  await expect(switcher).toContainText('feature');
  expect(git(repo, ['branch', '--show-current'])).toBe('feature');
  writeFileSync(join(repo, 'do-not-lose.txt'), 'Keep my uncommitted work.\n');
  await switcher.click(); await page.getByRole('button', { name: 'Select branch main', exact: true }).click();
  await expect(page.locator('.branch-preview .notice')).toContainText('Your uncommitted files and staging will move with you');
  await expect(page.getByRole('button', { name: 'Switch to main', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Switch to main', exact: true }).click();
  await expect(switcher).toContainText('main');
  expect(git(repo, ['branch', '--show-current'])).toBe('main');
  expect(git(repo, ['status', '--porcelain'])).toBe('?? do-not-lose.txt');
  expect(readFileSync(join(repo,'do-not-lose.txt'),'utf8')).toBe('Keep my uncommitted work.\n');
  writeFileSync(join(repo,'config.ts'),'overlapping work\n');
  await switcher.click();await page.getByRole('button',{name:'Select branch feature',exact:true}).click();
  await expect(page.locator('.branch-preview .notice')).toContainText('uncommitted changes');
  await expect(page.getByRole('button',{name:'Switch to feature',exact:true})).toBeDisabled();
  expect(git(repo,['branch','--show-current'])).toBe('main');
  expect(readFileSync(join(repo,'config.ts'),'utf8')).toBe('overlapping work\n');
});

test('before and after stay equal-width with independent horizontal and synchronized vertical scrolling', async ({ page }, testInfo) => {
  await connectRealCore(page, join(folder, 'fixed-diff-state.json')); await page.goto('/');
  await page.getByLabel('Add an existing repository').fill(repository); await page.getByRole('button', { name: 'Open', exact: true }).click();
  await page.getByRole('button', { name: /src\/auth\/long-lines.ts/ }).click();
  const before = page.getByRole('region', { name: 'Before code', exact: true }); const after = page.getByRole('region', { name: 'After code', exact: true });
  await expect(before).toBeVisible(); await expect(after).toBeVisible();
  const leftBox = await before.boundingBox(); const rightBox = await after.boundingBox();
  expect(Math.abs(leftBox!.width - rightBox!.width)).toBeLessThanOrEqual(1);
  expect(Math.abs(leftBox!.x + leftBox!.width - rightBox!.x)).toBeLessThanOrEqual(1);
  await before.evaluate(node => { node.scrollLeft = 500; node.scrollTop = 700; });
  await expect.poll(() => after.evaluate(node => node.scrollTop)).toBe(700);
  expect(await before.evaluate(node => node.scrollLeft)).toBeGreaterThan(0);
  expect(await after.evaluate(node => node.scrollLeft)).toBe(0);
  const rightAfter = await after.boundingBox(); expect(rightAfter!.x).toBe(rightBox!.x);
  const headers = page.locator('.split-labels'); const headerBox = await headers.boundingBox();
  expect(headerBox!.y + headerBox!.height).toBeLessThanOrEqual(rightAfter!.y + 1);
  await after.evaluate(node => { node.scrollLeft = 320; node.scrollTop = 1100; });
  await expect.poll(() => before.evaluate(node => node.scrollTop)).toBe(1100);
  expect(await before.evaluate(node => node.scrollLeft)).toBeGreaterThan(0);
  await page.screenshot({ path: testInfo.outputPath('fixed-diff-panes.png') });
});

test('parallel branch graph keeps reference labels, compact rows and merge topology readable', async ({ page }, testInfo) => {
  const repo = join(folder, 'parallel-graph'); mkdirSync(repo); git(repo, ['init', '-b', 'main']);
  writeFileSync(join(repo, 'README.md'), '# Parallel history\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'Start workspace']);
  const rootOid = git(repo, ['rev-parse', 'HEAD']); const tree = git(repo, ['rev-parse', 'HEAD^{tree}']);
  const tips = Array<string>(4).fill(rootOid);
  const create = (message: string, parents: string[], seconds: number) => execFileSync('git', ['-C', repo, '-c', 'user.name=GitNova Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit-tree', tree, ...parents.flatMap(parent => ['-p', parent]), '-m', message], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_DATE: `${seconds} +0000`, GIT_COMMITTER_DATE: `${seconds} +0000`, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).trim();
  const subjects = ['Refine workspace context', 'Preserve session cache', 'Improve release checks', 'Index historical changes'];
  for (let generation = 0; generation < 8; generation++) for (let branch = 0; branch < tips.length; branch++) tips[branch] = create(`${subjects[branch]} · ${generation + 1}`, [tips[branch]], 1_790_000_000 + generation * 60 + branch);
  const merge = create('Merge workspace navigation', [tips[0], tips[1]], 1_790_001_000);
  git(repo, ['update-ref', 'refs/heads/main', merge]);
  git(repo, ['update-ref', 'refs/remotes/origin/main', merge]);
  git(repo, ['update-ref', 'refs/tags/v0.2.0', merge]);
  for (let branch = 1; branch < tips.length; branch++) git(repo, ['update-ref', `refs/heads/${['', 'fix/session-cache', 'release/next', 'feature/history'][branch]}`, tips[branch]]);
  await connectRealCore(page, join(folder, 'parallel-state.json')); await page.goto('/');
  await page.getByLabel('Add an existing repository').fill(repo); await page.getByRole('button', { name: 'Open', exact: true }).click();
  const row = page.locator(`#commit-${merge}`);
  await expect(row).toBeVisible(); await expect(page.locator('.history-heading')).toContainText('Branch / Tag');
  await expect(row.locator('.graph-ref.local')).toHaveCount(1); await expect(row.locator('.graph-ref.tag').getByText('v0.2.0', { exact: true })).toBeVisible();
  await expect(row.locator('.merge-node')).toHaveCount(1); await expect(row.locator('.head-ring')).toHaveCount(1);
  expect(await row.evaluate(node => node.getBoundingClientRect().height)).toBe(36);
  const lanes = await page.locator('.graph-mark').evaluateAll(nodes => nodes.map(node => Number(node.getAttribute('data-lane'))));
  expect(Math.max(...lanes)).toBeGreaterThanOrEqual(3);
  const branchRow = page.locator(`#commit-${tips[3]}`); await branchRow.click();
  await expect(page.getByRole('heading', { name: `${subjects[3]} · 8` })).toBeVisible();
  const lane = await branchRow.locator('.graph-mark').getAttribute('data-lane'); const color = await branchRow.locator('.graph-mark').getAttribute('data-color');
  await page.locator('.history-scroll').evaluate(node => { node.scrollTop = node.scrollHeight; });
  await expect.poll(() => page.locator('.commit-row').filter({ hasText: `${subjects[3]} · 1` }).count()).toBe(1);
  await expect(page.locator('.commit-row').filter({ hasText: `${subjects[3]} · 1` }).locator('.graph-mark')).toHaveAttribute('data-lane', lane!);
  await expect(page.locator('.commit-row').filter({ hasText: `${subjects[3]} · 1` }).locator('.graph-mark')).toHaveAttribute('data-color', color!);
  await page.locator('.history-scroll').evaluate(node => { node.scrollTop = 0; });
  await expect(branchRow).toBeVisible();
  await page.getByRole('button', { name: 'Collapse diff', exact: true }).click();
  await page.screenshot({ path: testInfo.outputPath('parallel-graph.png') });
  await page.setViewportSize({ width: 820, height: 900 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(820);
  await page.locator('.history-scroll').evaluate(node => { node.scrollLeft = 100; });
  await expect.poll(async () => Math.round(await page.locator('.history-heading-viewport').evaluate(node => node.scrollLeft))).toBe(await page.locator('.history-scroll').evaluate(node => Math.round(node.scrollLeft)));
  const headerLeft = await page.locator('.history-heading > span:nth-child(3)').evaluate(node => node.getBoundingClientRect().left);
  const subjectLeft = await branchRow.locator('.commit-description').evaluate(node => node.getBoundingClientRect().left);
  expect(Math.abs(headerLeft - subjectLeft)).toBeLessThan(2);
});

test('remote selection fetches latest, creates tracking local and pulls an existing branch', async ({ page }, testInfo) => {
  test.setTimeout(120000);
  const writer = join(folder, 'remote-writer'); const repo = join(folder, 'remote-local'); mkdirSync(writer); git(writer, ['init', '-b', 'main']);
  writeFileSync(join(writer, 'README.md'), '# Remote workspace\n'); git(writer, ['add', '.']); git(writer, ['commit', '-m', 'Start remote project']); git(folder, ['clone', writer, repo]);
  git(repo, ['config', 'core.hooksPath', '.git/empty-hooks']); git(repo, ['config', 'core.attributesFile', '.git/empty-attributes']);
  // Created after cloning: no cached ref can expose it until the explicit Fetch action.
  git(writer, ['switch', '-c', 'feature/remote-api']); writeFileSync(join(writer, 'api.ts'), 'export const revision = 1;\n'); git(writer, ['add', '.']); git(writer, ['commit', '-m', 'Add remote API']);
  await connectRealCore(page, join(folder, 'remote-ui-state.json')); await page.goto('/'); await page.getByLabel('Add an existing repository').fill(repo); await page.getByRole('button', { name: 'Open', exact: true }).click();
  const switcher = page.getByRole('button', { name: 'Switch branch', exact: true }); await switcher.click();
  const remotesTab = page.getByRole('button', { name: /^Remotes / });
  await remotesTab.click();
  await expect(remotesTab).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: 'Open remote origin/feature/remote-api', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Fetch branches from origin', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Open remote origin/feature/remote-api', exact: true })).toBeVisible();
  expect(git(repo, ['branch', '--show-current'])).toBe('main');
  // Selecting the discovered remote fetches again, so the review sees this newer revision.
  writeFileSync(join(writer, 'api.ts'), 'export const revision = 2;\n'); git(writer, ['commit', '-am', 'Refresh remote API']); const latest = git(writer, ['rev-parse', 'HEAD']);
  await page.getByRole('button', { name: 'Open remote origin/feature/remote-api', exact: true }).click();
  await expect(page.locator('.remote-integration-summary')).toContainText('Create a local tracking branch'); await expect(page.locator('.branch-preview')).toContainText(latest.slice(0, 8));
  expect(git(repo, ['branch', '--show-current'])).toBe('main');
  await page.screenshot({ path: testInfo.outputPath('remote-branch-review.png') });
  await page.getByRole('button', { name: 'Create & open feature/remote-api', exact: true }).click(); await expect(switcher).toBeEnabled({ timeout: 45000 }); await expect(switcher).toContainText('feature/remote-api');
  expect(git(repo, ['rev-parse', 'HEAD'])).toBe(latest); expect(git(repo, ['rev-parse', '--symbolic-full-name', '@{upstream}'])).toBe('refs/remotes/origin/feature/remote-api');
  await switcher.click(); await page.getByRole('button', { name: /^Local / }).click(); await page.getByRole('button', { name: 'Select branch main', exact: true }).click(); await page.getByRole('button', { name: 'Switch to main', exact: true }).click(); await expect(switcher).toBeEnabled({ timeout: 45000 }); await expect(switcher).toContainText('main');
  writeFileSync(join(writer, 'api.ts'), 'export const revision = 3;\n'); git(writer, ['commit', '-am', 'Ship remote API']); const pulled = git(writer, ['rev-parse', 'HEAD']);
  await switcher.click(); await page.getByRole('button', { name: /^Remotes / }).click(); await page.getByRole('button', { name: 'Open remote origin/feature/remote-api', exact: true }).click(); await expect(page.locator('.remote-integration-summary')).toContainText('1 commit to pull');
  await page.getByRole('button', { name: 'Open & pull feature/remote-api', exact: true }).click(); await expect(switcher).toBeEnabled({ timeout: 45000 }); await expect(switcher).toContainText('feature/remote-api');
  expect(git(repo, ['rev-parse', 'HEAD'])).toBe(pulled); expect(git(repo, ['show', 'HEAD:api.ts'])).toBe('export const revision = 3;');
});

test('switching parent branch with a submodule pointer change preserves the child checkout', async ({ page }, testInfo) => {
  test.setTimeout(90000);
  const childSource = join(folder, 'child-source'); const repo = join(folder, 'submodule-parent'); mkdirSync(childSource); mkdirSync(repo);
  git(childSource, ['init', '-b', 'main']); writeFileSync(join(childSource, 'child.ts'), 'export const version = 1;\n'); git(childSource, ['add', '.']); git(childSource, ['commit', '-m', 'Module version one']); const first = git(childSource, ['rev-parse', 'HEAD']);
  writeFileSync(join(childSource, 'child.ts'), 'export const version = 2;\n'); git(childSource, ['commit', '-am', 'Module version two']); const second = git(childSource, ['rev-parse', 'HEAD']);
  git(repo, ['init', '-b', 'main']); git(repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', childSource, 'packages/module']); const child = join(repo, 'packages/module'); git(child, ['switch', '--detach', first]); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'Record module version one']);
  git(repo, ['switch', '-c', 'develop']); git(child, ['switch', '--detach', second]); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'Record module version two']); git(repo, ['switch', '--no-recurse-submodules', 'main']); git(child, ['switch', '--detach', first]);
  await connectRealCore(page, join(folder, 'submodule-ui-state.json')); await page.goto('/'); await page.getByLabel('Add an existing repository').fill(repo); await page.getByRole('button', { name: 'Open', exact: true }).click();
  const switcher = page.getByRole('button', { name: 'Switch branch', exact: true }); await switcher.click(); await page.getByRole('button', { name: 'Select branch develop', exact: true }).click();
  await expect(page.locator('.branch-submodules')).toContainText('Submodule checkouts stay in place'); await expect(page.locator('.branch-submodules')).toContainText(first.slice(0, 8)); await expect(page.locator('.branch-submodules')).toContainText(second.slice(0, 8));
  await expect(page.getByRole('button', { name: 'Switch to develop', exact: true })).toBeEnabled(); await page.screenshot({ path: testInfo.outputPath('submodule-branch-review.png') });
  await page.getByRole('button', { name: 'Switch to develop', exact: true }).click(); await expect(switcher).toContainText('develop'); await expect(switcher).toBeEnabled();
  expect(git(child, ['rev-parse', 'HEAD'])).toBe(first); expect(git(repo, ['rev-parse', 'HEAD:packages/module'])).toBe(second); await expect(page.locator('.status-line')).toContainText('1 working tree change');
  await switcher.click(); await page.getByRole('button', { name: 'Select branch main', exact: true }).click(); await page.getByRole('button', { name: 'Switch to main', exact: true }).click(); await expect(switcher).toContainText('main'); await expect(switcher).toBeEnabled();
  expect(git(child, ['rev-parse', 'HEAD'])).toBe(first); expect(git(repo, ['status', '--porcelain'])).toBe('');
});

test('working changes keep both stages, composer and selected diff coherent through review', async ({ page }, testInfo) => {
  test.setTimeout(90000);
  const repo = join(folder, 'workflow-layout'); mkdirSync(repo); git(repo, ['init', '-b', 'main']);
  writeFileSync(join(repo, 'partial.txt'), 'base-version\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'Start workflow']);
  writeFileSync(join(repo, 'partial.txt'), 'staged-version\n'); writeFileSync(join(repo, 'ready.txt'), 'SECOND-STAGED-FILE\n'); git(repo, ['add', '.']);
  writeFileSync(join(repo, 'partial.txt'), 'working-version\n');
  for (let i = 0; i < 45; i++) writeFileSync(join(repo, `pending-${i.toString().padStart(2, '0')}.txt`), 'UNSTAGED-ONLY\n');
  await connectRealCore(page, join(folder, 'workflow-state.json')); await page.goto('/'); await page.getByLabel('Add an existing repository').fill(repo); await page.getByRole('button', { name: 'Open', exact: true }).click();
  await page.locator('.working-row').click();
  await expect(page.getByRole('region', { name: 'Unstaged files', exact: true })).toBeVisible(); await expect(page.getByRole('region', { name: 'Staged files', exact: true })).toBeVisible();
  await expect(page.locator('.unstaged-group').getByRole('button',{name:'Stage all changes…',exact:true})).toBeEnabled(); await expect(page.locator('.staged-group')).toContainText('In next commit');
  const composer = page.locator('.commit-compose'); const initialButtonBottom = await page.getByRole('button', { name: 'Review commit', exact: true }).evaluate(node => node.getBoundingClientRect().bottom);
  await page.locator('.unstaged-group .changed-file').filter({ hasText: 'partial.txt' }).click(); await expect(page.getByLabel('Working file diff')).toContainText('+working-version'); await expect(page.getByLabel('Working file diff')).toContainText('Index → Working tree');
  await page.locator('.staged-group .changed-file').filter({ hasText: 'partial.txt' }).click(); await expect(page.getByLabel('Working file diff')).toContainText('+staged-version'); await expect(page.getByLabel('Working file diff')).not.toContainText('+working-version');
  await page.getByLabel('Summary', { exact: true }).fill('Keep the prepared changes together'); await page.getByLabel('Description optional').fill('The working copy still has another revision.');
  await page.screenshot({ path: testInfo.outputPath('working-sequence.png') });
  await page.getByRole('button', { name: 'Review commit', exact: true }).click(); await expect(page.getByLabel('Staged commit preview')).toContainText('+staged-version');
  await page.locator('.staged-group .changed-file').filter({ hasText: 'ready.txt' }).click(); await expect(page.getByLabel('Staged commit preview')).toContainText('SECOND-STAGED-FILE');
  await expect(page.getByLabel('Staged commit preview')).not.toContainText('UNSTAGED-ONLY'); await expect(page.getByRole('button', { name: 'Commit staged changes', exact: true })).toBeEnabled();
  expect(Math.abs(await page.getByRole('button', { name: 'Commit staged changes', exact: true }).evaluate(node => node.getBoundingClientRect().bottom) - initialButtonBottom)).toBeLessThan(2);
  await page.getByRole('button', { name: 'Back to changes', exact: true }).click(); await expect(page.getByLabel('Summary', { exact: true })).toHaveValue('Keep the prepared changes together'); await expect(page.getByLabel('Description optional')).toHaveValue('The working copy still has another revision.');
  await page.getByRole('button', { name: 'Review commit', exact: true }).click(); await expect(page.getByRole('button', { name: 'Commit staged changes', exact: true })).toBeEnabled();
  writeFileSync(join(repo, 'ready.txt'), 'EXTERNALLY-CHANGED-STAGED-CONTENT\n'); git(repo, ['add', 'ready.txt']);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByRole('alert')).toContainText('Working changes changed'); await expect(page.getByRole('button', { name: 'Commit staged changes', exact: true })).toHaveCount(0);
  await expect(page.getByLabel('Summary', { exact: true })).toHaveValue('Keep the prepared changes together');
  await page.locator('.unstaged-group .change-group-files').evaluate(node => { node.scrollTop = node.scrollHeight; }); await expect(page.locator('.staged-group .change-group-heading')).toBeVisible(); await expect(composer).toBeVisible();
  await page.setViewportSize({ width: 800, height: 600 }); await expect(page.getByRole('button', { name: 'Review commit', exact: true })).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(800);
  await page.screenshot({ path: testInfo.outputPath('working-sequence-compact.png') });
  // A clean repository keeps both empty states and explains why commit is unavailable.
  await page.setViewportSize({ width: 1360, height: 900 }); await page.getByRole('button', { name: 'Close working changes', exact: true }).click();
  await page.getByRole('button', { name: /My workspace/ }).click(); await page.getByLabel('Add an existing repository').fill(other); await page.getByRole('button', { name: 'Open', exact: true }).click(); await expect(page.locator('.repo-picker')).toContainText('project-web'); await page.locator('.working-row').click();
  await expect(page.locator('.unstaged-group')).toContainText('No unstaged files.'); await expect(page.locator('.staged-group')).toContainText('Stage a file'); await expect(page.getByRole('button', { name: 'Review commit', exact: true })).toBeDisabled(); await expect(page.locator('.commit-next')).toContainText('Stage files');
  await page.getByRole('button', { name: /My workspace/ }).click(); await page.getByRole('button', { name: /workflow-layout.*main/ }).click();
  await expect(page.locator('.repo-picker')).toContainText('workflow-layout'); await page.locator('.working-row').click();
  await expect(page.getByLabel('Summary', { exact: true })).toHaveValue('Keep the prepared changes together');
  await expect(page.getByLabel('Working file diff')).not.toContainText('# Project');
});

test('staged review selects exact raw paths with spaces, controls, quotes and non-UTF-8 bytes', async ({ page }) => {
  test.setTimeout(90000);
  const repo = join(folder, 'path-regression'); mkdirSync(repo); git(repo, ['init', '-b', 'main']); git(repo, ['commit', '--allow-empty', '-m', 'Start path checks']);
  const names = process.platform === 'win32' ? ['a.txt', 'space name.txt', 'ภาษาไทย.txt'] : ['a.txt', 'space name.txt', 'trailing ', 'quote".txt', 'tab\tname.txt', 'line\nname.txt', 'ภาษาไทย.txt'];
  const paths = names.map(name => Buffer.from(name));
  if (process.platform === 'linux') paths.push(Buffer.from([0xff, 46, 116, 120, 116]), Buffer.from([0xfe, 46, 116, 120, 116]));
  for (const [index, bytes] of paths.entries()) writeFileSync(Buffer.concat([Buffer.from(repo + '/'), bytes]), `PATH_MARKER_${index}\n++ b/not-a-header\n`);
  git(repo, ['add', '.']); git(repo, ['config', 'diff.noprefix', 'true']); git(repo, ['config', 'diff.mnemonicPrefix', 'true']);
  await connectRealCore(page, join(folder, 'path-regression.json')); await page.goto('/'); await page.getByLabel('Add an existing repository').fill(repo); await page.getByRole('button', { name: 'Open', exact: true }).click(); await expect(page.locator('.repo-picker')).toContainText('path-regression');
  await page.locator('.working-row').click(); await page.getByLabel('Summary', { exact: true }).fill('Review actual path identities'); await page.getByRole('button', { name: 'Review commit', exact: true }).click(); await expect(page.getByRole('button', { name: 'Commit staged changes', exact: true })).toBeEnabled();
  for (const [index, bytes] of paths.entries()) {
    // Native Unix paths are byte identities, even when two labels render identically.
    const row = process.platform === 'win32' ? page.locator('.staged-group .changed-file').filter({ hasText: bytes.toString() }) : page.locator(`.staged-group .changed-file[data-path-hex="${bytes.toString('hex')}"]`);
    await row.click(); const diff = page.getByLabel('Staged commit preview'); await expect(diff).toContainText(`PATH_MARKER_${index}`); await expect(diff).toContainText('++ b/not-a-header');
    for (const otherIndex of paths.keys()) if (otherIndex !== index) await expect(diff).not.toContainText(`PATH_MARKER_${otherIndex}`);
  }
});

test('refresh and external refs preserve graph position across repository switches and older pages', async ({ page }) => {
  test.setTimeout(90000);
  const repo = join(folder, 'position-regression'); mkdirSync(repo); git(repo, ['init', '-b', 'main']); git(repo, ['commit', '--allow-empty', '-m', 'History root']);
  const tree = git(repo, ['rev-parse', 'HEAD^{tree}']); let tip = git(repo, ['rev-parse', 'HEAD']);
  for (let i = 1; i <= 120; i++) tip = git(repo, ['commit-tree', tree, '-p', tip, '-m', `Position entry ${i}`]); git(repo, ['update-ref', 'refs/heads/main', tip]);
  await connectRealCore(page, join(folder, 'position-regression.json')); await page.goto('/'); await page.getByLabel('Add an existing repository').fill(repo); await page.getByRole('button', { name: 'Open', exact: true }).click(); await expect(page.locator('.repo-picker')).toContainText('position-regression');
  await page.getByRole('button', { name: 'Load older commits', exact: true }).click(); await expect(page.locator('.app-footer')).toContainText('1–121 commits');
  const history = page.locator('.history-scroll'); await history.evaluate(node => { node.scrollTop = 105 * 36; }); await expect.poll(() => history.evaluate(node => node.scrollTop)).toBe(105 * 36); const before = await history.evaluate(node => node.scrollTop);
  await page.getByRole('button', { name: 'Refresh', exact: true }).click(); await expect(page.getByRole('button', { name: 'Refresh', exact: true })).toBeEnabled({ timeout: 30000 });
  await page.getByRole('button', { name: /My workspace/ }).click(); await page.getByLabel('Add an existing repository').fill(other); await page.getByRole('button', { name: 'Open', exact: true }).click(); await expect(page.locator('.repo-picker')).toContainText('project-web');
  await page.getByRole('button', { name: /My workspace/ }).click(); await page.getByRole('button', { name: /position-regression.*main/ }).click(); await expect(page.locator('.repo-picker')).toContainText('position-regression'); await expect.poll(() => history.evaluate(node => node.scrollTop)).toBe(before);
  const next = git(repo, ['commit-tree', tree, '-p', tip, '-m', 'New external head']); git(repo, ['update-ref', 'refs/heads/main', next]); await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('.app-footer')).toContainText('1–122 commits', { timeout: 30000 }); await expect.poll(() => history.evaluate(node => node.scrollTop)).toBe(before + 36);
});

test('failed commit result survives leaving working changes while a hook is pending', async ({ page }) => {
  test.setTimeout(90000);
  const repo = join(folder, 'receipt-regression'); mkdirSync(repo); git(repo, ['init', '-b', 'main']); writeFileSync(join(repo, 'file.txt'), 'baseline\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'Receipt history root']);
  git(repo, ['config', 'user.name', 'GitNova Test']); git(repo, ['config', 'user.email', 'test@example.invalid']); git(repo, ['config', 'commit.gpgsign', 'false']); git(repo, ['config', 'core.hooksPath', '.git/hooks']);
  writeFileSync(join(repo, 'file.txt'), 'prepared\n'); git(repo, ['add', '.']); const before = git(repo, ['rev-parse', 'HEAD']);
  const hook = join(repo, '.git/hooks/pre-commit'); writeFileSync(hook, '#!/bin/sh\nsleep 3\necho EXPECTED_HOOK_FAILURE >&2\nexit 1\n'); chmodSync(hook, 0o755);
  await connectRealCore(page, join(folder, 'receipt-regression.json')); await page.goto('/'); await page.getByLabel('Add an existing repository').fill(repo); await page.getByRole('button', { name: 'Open', exact: true }).click(); await expect(page.locator('.repo-picker')).toContainText('receipt-regression');
  await page.locator('.working-row').click(); await page.getByLabel('Summary', { exact: true }).fill('Review a pending operation'); await page.getByRole('button', { name: 'Review commit', exact: true }).click(); await page.getByRole('button', { name: 'Commit staged changes', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Committing…', exact: true })).toBeDisabled(); await expect(page.getByRole('button', { name: 'Switch branch', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: /Receipt history root/ }).click(); await expect(page.getByRole('heading', { name: 'Receipt history root' })).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('EXPECTED_HOOK_FAILURE', { timeout: 45000 }); expect(git(repo, ['rev-parse', 'HEAD'])).toBe(before); expect(git(repo, ['show', ':file.txt'])).toBe('prepared');
  await page.locator('.working-row').click(); await expect(page.getByRole('alert')).toContainText('EXPECTED_HOOK_FAILURE'); await expect(page.getByLabel('Summary', { exact: true })).toHaveValue('Review a pending operation');
  await page.getByRole('button', { name: 'Dismiss error', exact: true }).click(); await expect(page.getByRole('alert')).toHaveCount(0);
});

test('related submodule initialize and recorded restore are previewed without changing parent staging', async ({ page }, testInfo) => {
  test.setTimeout(180000);
  const source = join(folder, 'initialize-source'); const parent = join(folder, 'initialize-parent'); const repo = join(folder, 'initialize-local'); mkdirSync(source); mkdirSync(parent);
  git(source, ['init', '-b', 'main']); writeFileSync(join(source, 'file.txt'), 'first\n'); git(source, ['add', '.']); git(source, ['commit', '-m', 'Module first']); const first = git(source, ['rev-parse', 'HEAD']);
  writeFileSync(join(source, 'file.txt'), 'second\n'); git(source, ['commit', '-am', 'Module second']); const second = git(source, ['rev-parse', 'HEAD']);
  git(parent, ['init', '-b', 'main']); git(parent, ['-c', 'protocol.file.allow=always', 'submodule', 'add', source, 'packages/module']); git(join(parent, 'packages/module'), ['switch', '--detach', first]); git(parent, ['add', '.']); git(parent, ['commit', '-m', 'Recorded first module']); git(folder, ['clone', parent, repo]);
  await connectRealCore(page, join(folder, 'initialize-state.json')); await page.goto('/'); await page.getByLabel('Add an existing repository').fill(repo); await page.getByRole('button', { name: 'Open', exact: true }).click(); await expect(page.locator('.repo-picker')).toContainText('initialize-local');
  await page.getByRole('button', { name: /My workspace/ }).click(); await page.getByRole('region', { name: 'Workspaces and repositories' }).getByRole('button', { name: 'Initialize…', exact: true }).click();
  const review = page.getByRole('region', { name: 'Review submodule packages/module', exact: true }); await expect(review).toContainText(first.slice(0, 12), { timeout: 30000 }); await expect(review).toContainText('Not initialized');
  // Inspection between preview and apply must not refresh the index and stale its token.
  const reviewedIndex = readFileSync(join(repo, '.git/index'));
  expect(git(repo, ['--no-optional-locks', 'status', '--porcelain'])).toBe('');
  expect(readFileSync(join(repo, '.git/index'))).toEqual(reviewedIndex);
  await page.screenshot({ path: testInfo.outputPath('initialize-recorded.png') });
  await page.getByRole('button', { name: 'Initialize recorded version', exact: true }).click(); await expect(page.locator('.submodule-open')).toContainText(`checkout ${first.slice(0, 8)}`, { timeout: 45000 }); await expect(page.getByRole('button', { name: 'Switch branch', exact: true })).toBeEnabled({ timeout: 30000 });
  const child = join(repo, 'packages/module'); expect(git(child, ['rev-parse', 'HEAD'])).toBe(first); expect(git(repo, ['status', '--porcelain'])).toBe('');
  // Stage a different recorded pointer without moving the child checkout: Restore must use INDEX, not HEAD.
  git(repo, ['update-index', '--cacheinfo', `160000,${second},packages/module`]);
  await expect(page.getByRole('region', { name: 'Workspaces and repositories' })).toBeVisible();
  await page.getByRole('button', { name: /My workspace/ }).click(); await expect(page.getByRole('region', { name: 'Workspaces and repositories' })).toBeHidden(); // close picker
  await page.evaluate(() => window.dispatchEvent(new Event('focus'))); await page.getByRole('button', { name: /My workspace/ }).click();
  // Reopening the picker refreshes discovery; the staged pointer is shown independently.
  await expect(page.getByRole('region', { name: 'Workspaces and repositories' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Workspaces and repositories' }).getByRole('button', { name: 'Restore recorded…', exact: true })).toBeVisible({ timeout: 30000 });
  await page.getByRole('region', { name: 'Workspaces and repositories' }).getByRole('button', { name: 'Restore recorded…', exact: true }).click(); await expect(review).toContainText(second.slice(0, 12), { timeout: 30000 }); await expect(review).toContainText('staged pointer');
  await page.screenshot({ path: testInfo.outputPath('restore-recorded.png') }); await page.getByRole('button', { name: 'Restore recorded version', exact: true }).click(); await expect(page.locator('.submodule-open')).toContainText(`checkout ${second.slice(0, 8)}`, { timeout: 45000 });
  expect(git(child, ['rev-parse', 'HEAD'])).toBe(second); expect(git(repo, ['rev-parse', 'HEAD:packages/module'])).toBe(first); expect(git(repo, ['status', '--porcelain'])).toBe('M  packages/module');
  await expect(page.getByRole('region', { name: 'Workspaces and repositories' }).getByRole('button', { name: 'Restore recorded…', exact: true })).toHaveCount(0);
  await page.locator('.submodule-open').click(); await expect(page.locator('.repo-picker')).toContainText('module'); await expect(page.locator('.branch-current')).toContainText(second.slice(0, 8));
});

test('working count expands 127 untracked files consistently across graph, status and staging', async ({ page }, testInfo) => {
  test.setTimeout(90000);
  const repo = join(folder, 'count-127'); mkdirSync(repo); git(repo, ['init', '-b', 'main']);
  for (let i = 0; i < 127; i++) { const bucket = join(repo, `bucket-${i % 12}`); mkdirSync(bucket, { recursive: true }); writeFileSync(join(bucket, `file${i}.txt`), 'new file\n'); }
  await connectRealCore(page, join(folder, 'count-127-state.json')); await page.goto('/'); await page.getByLabel('Add an existing repository').fill(repo); await page.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(page.locator('.working-row .change-count')).toHaveText('127'); await expect(page.locator('.status-line')).toContainText('127 working tree changes'); await expect(page.locator('.app-footer')).toContainText('0 commits loaded');
  await page.locator('.working-row').click(); await expect(page.locator('.working-context')).toContainText('127 changed files'); await expect(page.locator('.unstaged-group .changed-file')).toHaveCount(127);
  await page.locator('.unstaged-group .changed-file').filter({ hasText: 'bucket-0/file0.txt' }).click(); await page.getByRole('button', { name: 'Stage file', exact: true }).click();
  await expect(page.locator('.staged-group .changed-file')).toHaveCount(1); await expect(page.locator('.unstaged-group .changed-file')).toHaveCount(126); await expect(page.locator('.working-row .change-count')).toHaveText('127'); await expect(page.locator('.working-context')).toContainText('127 changed files');
  await page.screenshot({ path: testInfo.outputPath('consistent-127-files.png') });
});

test('graph context actions and double click checkout preserve scoped branches, tags and detached commits', async ({ page }, testInfo) => {
  test.setTimeout(180000); page.setDefaultTimeout(15000); const browserErrors: string[] = []; page.on('console', message => { if (message.type() === 'error') browserErrors.push(message.text()); }); page.on('pageerror', error => browserErrors.push(error.message));
  const repo = join(folder, 'graph-actions'); mkdirSync(repo); git(repo, ['init', '-b', 'main']);
  writeFileSync(join(repo, 'file.txt'), 'base\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'Graph action base']); const base = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['switch', '-c', 'feature/graph']); writeFileSync(join(repo, 'file.txt'), 'middle\n'); git(repo, ['commit', '-am', 'Unlabelled graph commit']); const middle = git(repo, ['rev-parse', 'HEAD']);
  writeFileSync(join(repo, 'file.txt'), 'tip\n'); git(repo, ['commit', '-am', 'Graph action feature']); const tip = git(repo, ['rev-parse', 'HEAD']); git(repo, ['switch', 'main']);
  await connectRealCore(page, join(folder, 'graph-actions-state.json')); await page.goto('/'); await page.getByLabel('Add an existing repository').fill(repo); await page.getByRole('button', { name: 'Open', exact: true }).click();
  const feature = page.locator(`button#commit-${tip}`); const root = page.locator(`button#commit-${base}`); const node = page.locator(`button#commit-${middle} .graph-mark`);
  await feature.click({ button: 'right' }); const menu = page.getByRole('menu', { name: 'Commit actions' }); await expect(menu).toBeVisible(); await expect(menu.getByRole('menuitem', { name: 'Checkout feature/graph', exact: true })).toBeVisible(); await page.screenshot({ path: testInfo.outputPath('graph-context-menu.png') });
  await menu.getByRole('menuitem', { name: 'Create branch here…', exact: true }).click(); await page.getByLabel('New branch name', { exact: true }).fill('review/from-graph'); await page.getByRole('button', { name: 'Review branch', exact: true }).click();
  const review = page.getByRole('region', { name: 'Review graph action' }); await expect(review).toContainText(tip.slice(0, 12)); expect(git(repo, ['branch', '--show-current'])).toBe('main'); await page.screenshot({ path: testInfo.outputPath('graph-create-branch-review.png') });
  await page.getByRole('button', { name: 'Create & open review/from-graph', exact: true }).click(); await expect(review).toBeHidden({ timeout: 30000 }); await expect(page.locator('.branch-current')).toBeEnabled(); expect(git(repo, ['rev-parse', 'HEAD'])).toBe(tip); expect(git(repo, ['rev-parse', 'main'])).toBe(base); expect(git(repo, ['rev-parse', 'feature/graph'])).toBe(tip);
  // Two co-located local branches are ambiguous: double clicking the node opens choices.
  await feature.locator('.graph-mark').dblclick(); await expect(menu).toBeVisible(); await expect(menu.getByRole('menuitem', { name: 'Checkout feature/graph', exact: true })).toBeVisible(); await expect(menu.getByRole('menuitem', { name: /Checkout review\/from-graph/ })).toBeDisabled(); await page.keyboard.press('Escape');
  // A specific badge has exact identity even when the same commit has multiple branches.
  await feature.locator('[data-ref-name="refs/heads/feature/graph"]').dblclick(); await expect(page.getByRole('button', { name: 'Switch to feature/graph', exact: true })).toBeEnabled(); await page.getByRole('button', { name: 'Switch to feature/graph', exact: true }).click(); await expect(review).toBeHidden({ timeout: 30000 }); expect(git(repo, ['branch', '--show-current'])).toBe('feature/graph');
  await node.dblclick(); await expect(review).toContainText('Detached HEAD:'); await expect(review).toContainText(middle.slice(0, 12)); expect(git(repo, ['branch', '--show-current'])).toBe('feature/graph'); await page.getByRole('button', { name: 'Checkout commit (detached)', exact: true }).click(); await expect(review).toBeHidden({ timeout: 30000 }); expect(git(repo, ['rev-parse', 'HEAD'])).toBe(middle); expect(git(repo, ['branch', '--show-current'])).toBe('');
  // A retained historical commit can be left by double clicking a local branch node.
  await root.locator('.graph-mark').dblclick(); await expect(page.getByRole('button', { name: 'Switch to main', exact: true })).toBeEnabled(); await page.getByRole('button', { name: 'Switch to main', exact: true }).click(); await expect(review).toBeHidden({ timeout: 30000 }); expect(git(repo, ['branch', '--show-current'])).toBe('main');
  await feature.focus(); await page.keyboard.press('Shift+F10'); await expect(menu).toBeVisible(); await page.keyboard.press('End'); await expect(menu.getByRole('menuitem').last()).toBeFocused(); await page.keyboard.press('Escape'); await expect(feature).toBeFocused();
  await root.click({ button: 'right' }); await menu.getByRole('menuitem', { name: 'Create tag…', exact: true }).click(); await page.getByLabel('Tag name', { exact: true }).fill('graph/v1'); await page.getByLabel('Tag type',{exact:true}).selectOption('lightweight'); await page.getByRole('button', { name: 'Review tag', exact: true }).click(); await expect(review).toContainText(base.slice(0, 12)); await page.getByRole('button', { name: 'Create reviewed tag', exact: true }).click(); await expect(review).toContainText('Tag created: graph/v1'); await review.getByRole('button',{name:'Close',exact:true}).click(); await expect(review).toBeHidden({ timeout: 30000 }); expect(git(repo, ['rev-parse', 'refs/tags/graph/v1'])).toBe(base); expect(git(repo, ['branch', '--show-current'])).toBe('main');
  // Keep menu controls reachable at the viewport boundary on a small desktop window.
  await page.setViewportSize({ width: 800, height: 600 }); await root.evaluate(node => node.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 790, clientY: 590, button: 2 }))); await expect(menu).toBeVisible();
  const box = await menu.boundingBox(); expect(box!.x).toBeGreaterThanOrEqual(0); expect(box!.y).toBeGreaterThanOrEqual(0); expect(box!.x + box!.width).toBeLessThanOrEqual(800); expect(box!.y + box!.height).toBeLessThanOrEqual(600); await page.screenshot({ path: testInfo.outputPath('graph-context-compact.png') });
  await page.keyboard.press('Escape'); await root.dispatchEvent('contextmenu'); await expect(menu).toBeVisible(); expect(browserErrors).toEqual([]);
});

test('double clicking a remote graph ref fetches and reviews its exact local tracking checkout', async ({ page }, testInfo) => {
  test.setTimeout(120000);
  const writer = join(folder, 'graph-remote-writer'); const repo = join(folder, 'graph-remote-local'); mkdirSync(writer); git(writer, ['init', '-b', 'main']); writeFileSync(join(writer, 'file.txt'), 'base\n'); git(writer, ['add', '.']); git(writer, ['commit', '-m', 'Remote graph base']);
  git(writer, ['switch', '-c', 'feature/context']); writeFileSync(join(writer, 'feature.txt'), 'cached\n'); git(writer, ['add', '.']); git(writer, ['commit', '-m', 'Remote graph cached']); git(writer, ['switch', 'main']); git(folder, ['clone', writer, repo]); git(repo, ['config', 'core.hooksPath', '.git/empty-hooks']);
  git(writer, ['switch', 'feature/context']); writeFileSync(join(writer, 'feature.txt'), 'latest\n'); git(writer, ['commit', '-am', 'Remote graph latest']); const latest = git(writer, ['rev-parse', 'HEAD']);
  await connectRealCore(page, join(folder, 'graph-remote-state.json')); await page.goto('/'); await page.getByLabel('Add an existing repository').fill(repo); await page.getByRole('button', { name: 'Open', exact: true }).click();
  await page.locator('[data-ref-name="refs/remotes/origin/feature/context"]').dblclick(); const review = page.getByRole('region', { name: 'Review graph action' }); await expect(review).toContainText(latest.slice(0, 12), { timeout: 45000 }); expect(git(repo, ['branch', '--show-current'])).toBe('main'); await page.screenshot({ path: testInfo.outputPath('graph-remote-review.png') });
  await page.getByRole('button', { name: 'Create & open feature/context', exact: true }).click(); await expect(review).toBeHidden({ timeout: 30000 }); expect(git(repo, ['rev-parse', 'HEAD'])).toBe(latest); expect(git(repo, ['rev-parse', '--symbolic-full-name', '@{upstream}'])).toBe('refs/remotes/origin/feature/context');
});

async function managementFixture(page: Page, label: string) {
  const repo = join(folder, label), bare = join(folder, `${label}.git`); mkdirSync(repo); git(repo, ['init', '-b', 'main']);
  writeFileSync(join(repo, 'file.txt'), 'base\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'Management root']); const base = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['switch', '-c', 'feature/manage']); writeFileSync(join(repo, 'file.txt'), 'feature\n'); git(repo, ['commit', '-am', 'Management feature']); const tip = git(repo, ['rev-parse', 'HEAD']); git(repo, ['branch', 'spare']); git(repo, ['-c', 'tag.gpgSign=false', 'tag', '-a', 'review/tag', '-m', 'Keep annotation']); const tagObject = git(repo, ['rev-parse', 'refs/tags/review/tag']); git(repo, ['switch', 'main']);
  git(folder, ['init', '--bare', bare]); git(repo, ['remote', 'add', 'origin', bare]); git(repo, ['push', 'origin', 'main']); git(repo, ['config', 'branch.main.description', 'Keep description']); writeFileSync(join(repo, 'file.txt'), 'uncommitted work stays\n');
  await connectRealCore(page, join(folder, `${label}-state.json`)); await page.goto('/'); await page.getByLabel('Add an existing repository').fill(repo); await page.getByRole('button', { name: 'Open', exact: true }).click();
  const manage = async (oid: string, kind: string, name: string) => { await page.locator(`button#commit-${oid}`).click({ button: 'right' }); await page.getByRole('menuitem', { name: `Manage ${kind} ${name}…`, exact: true }).click(); };
  return { repo, bare, base, tip, tagObject, manage, panel: page.locator('.ref-manager') };
}
test('graph management renames, configures upstream and retains deleted branch and annotated tag objects', async ({ page }, testInfo) => {
  test.setTimeout(180000); page.setDefaultTimeout(20000); const {repo,bare,base,tip,tagObject,manage,panel}=await managementFixture(page,'manage-refs');
  await manage(base,'branch','main'); await panel.getByRole('button',{name:'Rename branch…',exact:true}).click(); await page.getByLabel('New branch name',{exact:true}).fill('renamed/main'); await page.getByRole('button',{name:'Review rename',exact:true}).click(); await expect(panel).toContainText('main → renamed/main'); expect(git(repo,['branch','--show-current'])).toBe('main'); await page.screenshot({path:testInfo.outputPath('rename-branch-review.png')}); await panel.getByRole('button',{name:'Rename branch',exact:true}).click(); await expect(panel).toBeHidden({timeout:30000}); expect(git(repo,['branch','--show-current'])).toBe('renamed/main'); expect(git(repo,['config','branch.renamed/main.description'])).toBe('Keep description');
  await manage(base,'branch','renamed/main'); await panel.getByRole('button',{name:'Set or change upstream…',exact:true}).click(); await page.getByLabel('Remote',{exact:true}).selectOption('origin'); await page.getByLabel('Remote branch to track',{exact:true}).selectOption('main'); await page.getByRole('button',{name:'Review upstream',exact:true}).click(); await expect(panel).toContainText('refs/remotes/origin/main'); await panel.getByRole('button',{name:'Set upstream',exact:true}).click(); await expect(panel).toBeHidden({timeout:30000}); expect(git(repo,['rev-parse','--symbolic-full-name','@{upstream}'])).toBe('refs/remotes/origin/main');
  await manage(base,'branch','renamed/main'); await panel.getByRole('button',{name:'Remove upstream…',exact:true}).click(); await panel.getByRole('button',{name:'Remove upstream',exact:true}).click(); await expect(panel).toBeHidden({timeout:30000}); expect(git(repo,['for-each-ref','--format=%(upstream)','refs/heads/renamed/main'])).toBe('');
  await manage(tip,'branch','spare'); await panel.getByRole('button',{name:'Delete local branch…',exact:true}).click(); const backup=await panel.locator('.recovery-ref').innerText(); await page.screenshot({path:testInfo.outputPath('delete-branch-recovery-review.png')}); await panel.getByRole('button',{name:'Delete local branch',exact:true}).click(); await expect(panel).toBeHidden({timeout:30000}); expect(git(repo,['branch','--list','spare'])).toBe(''); expect(git(repo,['rev-parse',backup])).toBe(tip); await expect(page.getByRole('button',{name:'Copy recovery ref',exact:true})).toHaveAttribute('title',backup);
  await manage(tip,'tag','review/tag'); await panel.getByRole('button',{name:'Delete local tag…',exact:true}).click(); await expect(panel.locator('summary')).toBeVisible(); await panel.getByRole('button',{name:'Back',exact:true}).focus(); await page.keyboard.press('Shift+Tab'); await expect(panel.locator('summary')).toBeFocused(); await page.keyboard.press('Enter'); await expect(panel).toContainText('Keep annotation'); const tagBackup=await panel.locator('.recovery-ref').innerText(); await panel.getByRole('button',{name:'Delete local tag',exact:true}).click(); await expect(panel).toBeHidden({timeout:30000}); expect(git(repo,['tag','--list'])).toBe(''); expect(git(repo,['rev-parse',tagBackup])).toBe(tagObject); expect(git(bare,['rev-parse','main'])).toBe(base); expect(git(repo,['diff','--','file.txt'])).toContain('uncommitted work stays');
});
test('annotated tag review retains keyboard focus after pending animation frames', async ({page}) => {
  const {tip, manage, panel} = await managementFixture(page, 'tag-keyboard-focus');
  await manage(tip, 'tag', 'review/tag');
  await expect(panel.getByRole('button', {name:'Delete local tag…', exact:true})).toBeEnabled();
  // Release delayed focus callbacks after keyboard navigation, so the race
  // is reproducible without relying on CI load or arbitrary sleeps.
  const now = new Date('2026-01-01T00:00:00Z');
  await page.clock.install({time:now});
  await page.clock.pauseAt(new Date(now.getTime()+1000));
  await panel.getByRole('button', {name:'Delete local tag…', exact:true}).click();
  const summary = panel.locator('summary');
  await expect(summary).toBeVisible();
  const back = panel.getByRole('button', {name:'Back', exact:true});
  await back.focus();
  await page.keyboard.press('Shift+Tab');
  await expect(summary).toBeFocused();
  await page.clock.runFor(32);
  await expect(summary).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(panel).toContainText('Keep annotation');
  await expect(panel.locator('details')).toHaveAttribute('open', '');
  await page.keyboard.press('Tab');
  await expect(back).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(panel.getByRole('button', {name:'Delete local tag', exact:true})).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
});
test('graph push reviews first publication and sets upstream while preserving dirty work', async ({page},testInfo)=>{
  test.setTimeout(120000); const {repo,bare,base,tip,manage,panel}=await managementFixture(page,'push-graph'); await manage(tip,'branch','feature/manage'); await panel.getByRole('button',{name:'Push feature/manage…',exact:true}).click(); await page.getByLabel('Remote',{exact:true}).selectOption('origin'); await page.getByLabel('Destination branch',{exact:true}).selectOption({label:'Enter branch name…'});await page.getByLabel('Destination branch · Branch name',{exact:true}).fill('published/feature'); await page.getByLabel('Set this destination as upstream after push',{exact:true}).check(); await panel.getByText('Upload compatibility',{exact:true}).click();const buffered=panel.getByRole('checkbox',{name:'Use buffered HTTPS upload (16 MiB)',exact:true});await expect(buffered).not.toBeChecked();await buffered.check();await page.getByRole('button',{name:'Check destination & review',exact:true}).click();await expect(panel).toContainText('Buffered upload is available only for HTTPS destinations.');expect(git(bare,['for-each-ref','--format=%(refname)','refs/heads/published/feature'])).toBe('');await buffered.uncheck();await page.getByRole('button',{name:'Check destination & review',exact:true}).click(); await expect(panel).toContainText('Creates a new remote branch'); await expect(panel).toContainText('2 commits in this branch history'); await expect(panel).toContainText('First publication to this branch'); await expect(panel).toContainText(tip.slice(0,12)); expect(git(bare,['for-each-ref','--format=%(refname)','refs/heads/published/feature'])).toBe(''); await page.screenshot({path:testInfo.outputPath('push-outgoing-review.png')}); await panel.getByRole('button',{name:'Push reviewed branch',exact:true}).click(); await expect(panel).toBeHidden({timeout:45000}); expect(git(bare,['rev-parse','refs/heads/published/feature'])).toBe(tip); expect(git(bare,['rev-parse','main'])).toBe(base); expect(git(bare,['show','refs/heads/published/feature:file.txt'])).toBe('feature'); expect(git(repo,['config','branch.feature/manage.merge'])).toBe('refs/heads/published/feature'); expect(git(repo,['branch','--show-current'])).toBe('main'); await expect(page.locator('.status-line')).toContainText('Pushed feature/manage'); expect(git(repo,['diff','--','file.txt'])).toContain('uncommitted work stays');
});
test('graph push stops on a divergent destination',async({page},testInfo)=>{
  test.setTimeout(90000); const {repo,bare,tip,manage,panel}=await managementFixture(page,'divergent-push'); git(repo,['switch','-c','remote-side','main']); writeFileSync(join(repo,'remote.txt'),'remote work\n'); git(repo,['add','remote.txt']); git(repo,['commit','-m','Remote divergence']); const foreign=git(repo,['rev-parse','HEAD']); git(repo,['push','origin','remote-side:main']); git(repo,['switch','main']);
  await manage(tip,'branch','feature/manage'); await panel.getByRole('button',{name:'Push feature/manage…',exact:true}).click(); await page.getByLabel('Remote',{exact:true}).selectOption('origin'); await page.getByLabel('Destination branch',{exact:true}).selectOption('main'); await page.getByRole('button',{name:'Check destination & review',exact:true}).click(); await expect(panel).toContainText('destination is ahead or diverged'); await expect(panel.getByRole('button',{name:'Push reviewed branch',exact:true})).toBeDisabled(); await page.screenshot({path:testInfo.outputPath('push-divergence-blocked.png')}); expect(git(bare,['rev-parse','main'])).toBe(foreign);
});

test('graph merge conflict editor reviews actual result and finishes a two-parent commit', async ({ page }, testInfo) => {
  test.setTimeout(180000);
  const repo = join(folder, 'merge-editor'); mkdirSync(repo);
  git(repo, ['init', '-b', 'main']); git(repo, ['config', 'user.name', 'Merge Test']); git(repo, ['config', 'user.email', 'merge@example.invalid']); git(repo, ['config', 'commit.gpgsign', 'false']);
  writeFileSync(join(repo, 'conflict.txt'), 'base\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'Merge base']);
  git(repo, ['switch', '-c', 'incoming']); writeFileSync(join(repo, 'conflict.txt'), 'incoming version\n'); git(repo, ['commit', '-am', 'Incoming merge work']);
  const incoming = git(repo, ['rev-parse', 'HEAD']); git(repo, ['switch', 'main']); writeFileSync(join(repo, 'conflict.txt'), 'current version\n' + Array.from({ length: 20 }, (_, i) => `current context ${i}\n`).join('')); git(repo, ['commit', '-am', 'Current merge work']);
  const original = git(repo, ['rev-parse', 'HEAD']);
  await connectRealCore(page, join(folder, 'merge-editor-state.json')); await page.goto('/');
  await page.getByLabel('Add an existing repository').fill(repo); await page.getByRole('button', { name: 'Open', exact: true }).click();
  await page.getByRole('button', { name: /Incoming merge work/ }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Merge into main…', exact: true }).click();
  await expect(page.getByText('1 predicted conflicts.', { exact: false })).toBeVisible({ timeout: 30000 });
  expect(git(repo, ['rev-parse', 'HEAD'])).toBe(original);
  await page.getByRole('button', { name: 'Start merge', exact: true }).click();
  const inspector = page.getByLabel('Merge working changes', { exact: true });
  await expect(inspector).toBeVisible({ timeout: 45000 });
  await expect(inspector).toContainText('1 unresolved conflicts');
  await expect(page.getByLabel('Current conflict version',{exact:true})).toContainText('current version');
  await expect(page.getByLabel('Incoming conflict version',{exact:true})).toContainText('incoming version');
  await expect(page.getByRole('textbox',{name:'Edit merge result',exact:true})).toHaveAttribute('readonly','');
  await page.getByRole('button', { name: 'Edit result', exact: true }).click();
  const editor = page.getByRole('textbox', { name: 'Edit merge result', exact: true });
  await editor.fill(Array.from({ length: 400 }, (_, i) => `edited line ${i}`).join('\n'));
  await editor.evaluate(async node => { node.scrollTop = 1000; await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))); });
  // The shorter read-only pane must not drag the longer active editor back up.
  expect(await editor.evaluate(node => node.scrollTop)).toBeGreaterThanOrEqual(999);
  await editor.fill('combined reviewed result\n');
  await page.getByRole('button', { name: 'Review edited result', exact: true }).click();
  await expect(page.getByLabel('Merge diff', { exact: true })).toContainText('combined reviewed result', { timeout: 30000 });
  expect(readFileSync(join(repo, 'conflict.txt'), 'utf8')).toContain('<<<<<<<');
  await page.screenshot({ path: testInfo.outputPath('merge-resolution-review.png') });
  await page.getByRole('button', { name: 'Apply resolution', exact: true }).click();
  await expect(inspector).toContainText('All conflicts resolved.', { timeout: 45000 });
  expect(git(repo, ['show', ':conflict.txt'])).toBe('combined reviewed result');
  await page.getByLabel('Merge message', { exact: true }).fill('Merge incoming with reviewed resolution');
  await page.getByRole('button', { name: 'Review merge commit', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Finish merge', exact: true })).toBeEnabled({ timeout: 30000 });
  await page.getByRole('button', { name: 'Finish merge', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Merge incoming with reviewed resolution', exact: true })).toBeVisible({ timeout: 45000 });
  expect(git(repo, ['show', '-s', '--format=%P', 'HEAD'])).toBe(`${original} ${incoming}`);
  expect(readFileSync(join(repo, 'conflict.txt'), 'utf8')).toBe('combined reviewed result\n');
});

test('graph fast-forward and reviewed abort use the existing inspector', async ({ page }) => {
  test.setTimeout(180000);
  const repo = join(folder, 'merge-abort'); mkdirSync(repo); git(repo, ['init', '-b', 'main']); git(repo, ['config', 'user.name', 'Merge Test']); git(repo, ['config', 'user.email', 'merge@example.invalid']); git(repo, ['config', 'commit.gpgsign', 'false']);
  writeFileSync(join(repo, 'file.txt'), 'base\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'Base for abort']);
  git(repo, ['switch', '-c', 'incoming']); writeFileSync(join(repo, 'file.txt'), 'incoming\n'); git(repo, ['commit', '-am', 'Incoming abort work']); const incoming = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['switch', 'main']); writeFileSync(join(repo, 'file.txt'), 'current\n'); git(repo, ['commit', '-am', 'Current abort work']); const original = git(repo, ['rev-parse', 'HEAD']);
  await connectRealCore(page, join(folder, 'merge-abort-state.json')); await page.goto('/'); await page.getByLabel('Add an existing repository').fill(repo); await page.getByRole('button', { name: 'Open', exact: true }).click();
  await page.getByRole('button', { name: /Incoming abort work/ }).click({ button: 'right' }); await page.getByRole('menuitem', { name: 'Merge into main…', exact: true }).click(); await page.getByRole('button', { name: 'Start merge', exact: true }).click();
  await expect(page.getByLabel('Merge working changes', { exact: true })).toBeVisible({ timeout: 45000 });
  writeFileSync(join(repo, 'file.txt'), 'manual work before abort\n');
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(page.getByLabel('Merge diff', { exact: true })).toContainText('manual work before abort');
  await page.getByRole('button', { name: 'Review abort…', exact: true }).click();
  await expect(page.getByText('Recovery copy:', { exact: false })).toBeVisible({ timeout: 30000 });
  await page.getByRole('button', { name: 'Abort merge & save edits', exact: true }).click();
  await expect(page.getByLabel('Merge working changes', { exact: true })).toHaveCount(0, { timeout: 45000 });
  expect(git(repo, ['rev-parse', 'HEAD'])).toBe(original); expect(readFileSync(join(repo, 'file.txt'), 'utf8')).toBe('current\n');
  expect(git(repo, ['for-each-ref', '--format=%(objectname)', 'refs/gitnova/recovery/'])).toContain(incoming);
  // A separate clean branch fast-forwards to the same incoming commit without creating a merge commit.
  git(repo, ['switch', '-c', 'ff-check', `${incoming}^`]); await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await page.getByRole('button', { name: /Incoming abort work/ }).click({ button: 'right' }); await page.getByRole('menuitem', { name: 'Merge into ff-check…', exact: true }).click();
  await page.getByLabel('Merge method', { exact: true }).selectOption('fastForwardOnly');
  await page.getByRole('button', { name: 'Fast-forward branch', exact: true }).click();
  await expect.poll(() => git(repo, ['rev-parse', 'HEAD']), { timeout: 45000 }).toBe(incoming);
});

test('graph cherry-pick resolves and commits one parent, then revert adds an inverse commit', async ({ page }, testInfo) => {
  test.setTimeout(240000);
  const repo = join(folder, 'patch-ui'); mkdirSync(repo); git(repo, ['init', '-b', 'main']);
  writeFileSync(join(repo, 'change.txt'), 'base\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'Patch base']);
  git(repo, ['switch', '-c', 'source']); writeFileSync(join(repo, 'change.txt'), 'selected source\n'); git(repo, ['commit', '-am', 'Selected patch', '--author=Original Writer <original@example.invalid>']); const source = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['switch', 'main']); writeFileSync(join(repo, 'change.txt'), 'current destination\n'); git(repo, ['commit', '-am', 'Destination change']); const original = git(repo, ['rev-parse', 'HEAD']);
  await connectRealCore(page, join(folder, 'patch-ui-state.json')); await page.goto('/'); await page.getByLabel('Add an existing repository').fill(repo); await page.getByRole('button', { name: 'Open', exact: true }).click();
  await page.locator(`button#commit-${source}`).click({ button: 'right' }); await page.getByRole('menuitem', { name: 'Cherry-pick onto main…', exact: true }).click();
  await expect(page.getByText('1 predicted conflicts.', { exact: false })).toBeVisible({ timeout: 30000 }); expect(git(repo, ['rev-parse', 'HEAD'])).toBe(original);
  await page.getByRole('button', { name: 'Start cherry-pick', exact: true }).click(); const inspector = page.getByLabel('Cherry-pick working changes', { exact: true }); await expect(inspector).toBeVisible({ timeout: 45000 });
  await inspector.getByText('Whole-file choices',{exact:true}).click(); await page.getByRole('button', { name: 'Use incoming', exact: true }).click(); await expect(page.getByRole('button', { name: 'Apply resolution', exact: true })).toBeEnabled({ timeout: 30000 });
  await page.screenshot({ path: testInfo.outputPath('cherry-pick-resolution.png') });
  await page.getByRole('button', { name: 'Apply resolution', exact: true }).click(); await expect(inspector).toContainText('All conflicts resolved.', { timeout: 45000 });
  await page.getByRole('button', { name: 'Review cherry-pick commit', exact: true }).click(); await page.getByRole('button', { name: 'Finish cherry-pick', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Selected patch', exact: true })).toBeVisible({ timeout: 45000 }); const picked = git(repo, ['rev-parse', 'HEAD']); expect(git(repo, ['show', '-s', '--format=%P', 'HEAD'])).toBe(original); expect(git(repo, ['show', '-s', '--format=%an', 'HEAD'])).toBe('Original Writer');
  await page.locator(`button#commit-${picked}`).click({ button: 'right' }); await page.getByRole('menuitem', { name: 'Revert on main…', exact: true }).click(); await page.getByRole('button', { name: 'Start revert', exact: true }).click();
  await expect(page.getByLabel('Revert working changes', { exact: true })).toBeVisible({ timeout: 45000 }); expect(git(repo, ['rev-parse', 'HEAD'])).toBe(picked);
  await page.getByRole('button', { name: 'Review revert commit', exact: true }).click(); await page.getByRole('button', { name: 'Finish revert', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Revert "Selected patch"', exact: true })).toBeVisible({ timeout: 45000 }); expect(git(repo, ['show', '-s', '--format=%P', 'HEAD'])).toBe(picked); expect(readFileSync(join(repo, 'change.txt'), 'utf8')).toBe('current destination\n'); expect(git(repo, ['rev-parse', 'source'])).toBe(source);
});

test('reverting a graph merge requires a mainline parent and reviewed abort restores it', async ({ page }, testInfo) => {
  test.setTimeout(180000);
  const repo = join(folder, 'mainline-ui'); mkdirSync(repo); git(repo, ['init', '-b', 'main']);
  writeFileSync(join(repo, 'base.txt'), 'base\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'Mainline base']);
  git(repo, ['switch', '-c', 'source']); writeFileSync(join(repo, 'source.txt'), 'source\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'Source change']);
  git(repo, ['switch', 'main']); writeFileSync(join(repo, 'main.txt'), 'main\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'Mainline change']); git(repo, ['merge', '--no-ff', 'source', '-m', 'Selected merge for revert']); const original = git(repo, ['rev-parse', 'HEAD']);
  await connectRealCore(page, join(folder, 'mainline-ui-state.json')); await page.goto('/'); await page.getByLabel('Add an existing repository').fill(repo); await page.getByRole('button', { name: 'Open', exact: true }).click();
  await page.locator(`button#commit-${original}`).click({ button: 'right' }); await page.getByRole('menuitem', { name: 'Revert on main…', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Start revert', exact: true })).toBeDisabled(); await page.getByLabel('Mainline parent · change baseline', { exact: true }).selectOption('1');
  await expect(page.getByRole('button', { name: 'Start revert', exact: true })).toBeEnabled({ timeout: 30000 }); await page.screenshot({ path: testInfo.outputPath('revert-mainline-review.png') });
  await page.getByRole('button', { name: 'Start revert', exact: true }).click(); const inspector = page.getByLabel('Revert working changes', { exact: true }); await expect(inspector).toBeVisible({ timeout: 45000 }); await expect(inspector).toContainText('parent 1');
  await page.getByRole('button', { name: 'Review abort…', exact: true }).click(); await expect(inspector).toContainText('Git reset --merge', { timeout: 30000 }); await page.getByRole('button', { name: 'Abort revert & save edits', exact: true }).click();
  await expect(inspector).toHaveCount(0, { timeout: 45000 }); expect(git(repo, ['rev-parse', 'HEAD'])).toBe(original); expect(readFileSync(join(repo, 'source.txt'), 'utf8')).toBe('source\n');
});

function searchHistory(repo: string, count: number) {
  const parent = git(repo, ['rev-parse', 'HEAD']); let script = '';
  for (let i = 0; i < count; i++) {
    const message = i === 10 ? 'Workspace search needle\n\nNOVA-SEARCH older body line\n' : `Web history ${i}\n`;
    const data = `value ${i}\n`;
    script += `commit refs/heads/main\ncommitter Bob Workspace <bob@example.invalid> ${1700000000 + i} +0000\ndata ${Buffer.byteLength(message)}\n${message}${i === 0 ? `from ${parent}\n` : ''}M 100644 inline history.txt\ndata ${Buffer.byteLength(data)}\n${data}\n`;
  }
  script += 'done\n'; execFileSync('git', ['-C', repo, 'fast-import', '--quiet'], { input: script, stdio: ['pipe', 'pipe', 'pipe'] }); git(repo, ['reset', '--hard', 'HEAD']);
}
async function addSearchRepo(page: Page, path: string) {
  await page.locator('.repo-picker').click(); await page.getByLabel('Add an existing repository').fill(path); await page.getByRole('button', { name: 'Open', exact: true }).click();
}
test('workspace commit search scopes locate old history without checkout and preserve repository context', async ({ page }, testInfo) => {
  test.setTimeout(180000);
  const origin = join(folder, 'search-api'), web = join(folder, 'search-web');
  for (const repo of [origin, web]) { mkdirSync(repo); git(repo, ['init', '-b', 'main']); writeFileSync(join(repo, 'base.txt'), 'base\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'Search fixture base']); }
  searchHistory(web, 260); const target = git(web, ['rev-parse', 'HEAD~249']); const head = git(web, ['rev-parse', 'HEAD']); const index = readFileSync(join(web, '.git/index'));
  await connectRealCore(page, join(folder, 'search-state.json')); await page.goto('/'); await page.getByLabel('Add an existing repository').fill(origin); await page.getByRole('button', { name: 'Open', exact: true }).click(); await addSearchRepo(page, web);
  await page.locator('.repo-picker').click(); await page.locator('.repo-option-main').filter({ hasText: 'search-api' }).click();
  await expect(page.locator('.repo-picker')).toContainText('search-api'); await expect(page.getByRole('button', { name: /Search commits/ })).toBeEnabled();
  await page.keyboard.press('ControlOrMeta+k'); const search = page.getByRole('region', { name: 'Commit search', exact: true }); await expect(search).toBeVisible();
  await page.getByLabel('Search commit text, author or SHA', { exact: true }).fill('Workspace search needle'); await expect(search).toContainText('No matching commits in this scope.');
  await page.getByLabel('Commit search scope', { exact: true }).selectOption('workspace'); const result = search.locator('.commit-search-result'); await expect(result).toHaveCount(1); await expect(result).toContainText('search-web');
  await page.getByLabel('Commit search scope', { exact: true }).selectOption('selected'); await page.getByRole('checkbox', { name: /search-api/ }).uncheck(); await page.getByRole('checkbox', { name: /search-web/ }).check(); await expect(result).toHaveCount(1);
  await page.getByLabel('Commit search scope', { exact: true }).selectOption('workspace'); await expect(result).toHaveCount(1); await page.screenshot({ path: testInfo.outputPath('workspace-search-results.png') });
  await page.getByLabel('Search commit text, author or SHA', { exact: true }).focus(); await page.keyboard.press('ArrowDown'); await expect(result).toBeFocused(); await page.keyboard.press('Enter');
  await expect(search).toBeHidden({ timeout: 30000 }); await expect(page.locator('.repo-picker')).toContainText('search-web'); await expect(page.getByRole('heading', { name: 'Workspace search needle', exact: true })).toBeVisible(); await expect(page.locator(`button#commit-${target}`)).toBeFocused();
  await expect(page.getByLabel('Commit diff', { exact: true })).toContainText('value 10'); expect(git(web, ['rev-parse', 'HEAD'])).toBe(head); expect(git(web, ['symbolic-ref', '--short', 'HEAD'])).toBe('main'); expect(readFileSync(join(web, '.git/index'))).toEqual(index);
  await expect(page.locator('.history-wrap')).toContainText('Showing older history'); await page.screenshot({ path: testInfo.outputPath('workspace-search-focused-history.png') });
  const refresh = page.locator('.refresh'); await refresh.focus();
  await page.locator('.history-scroll').evaluate(node => { node.scrollTop += 120; }); await expect(refresh).toBeFocused();
  await expect(page.locator(`button#commit-${target}`)).toHaveClass(/selected/);
  await page.locator('.repo-picker').click(); await page.locator('.repo-option-main').filter({ hasText: 'search-api' }).click(); await expect(page.locator('.commit-row.selected')).toContainText('Search fixture base');
});

test('search reports unavailable repositories and retains failed-navigation context', async ({ page }, testInfo) => {
  test.setTimeout(120000); await page.setViewportSize({ width: 980, height: 760 });
  const origin = join(folder, 'search-origin'), target = join(folder, 'search-target'), moved = join(folder, 'search-target-moved');
  for (const [repo, subject] of [[origin, 'Stable search origin'], [target, 'Distinct target needle']]) { mkdirSync(repo); git(repo, ['init', '-b', 'main']); writeFileSync(join(repo, 'base.txt'), 'base\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', subject]); }
  await connectRealCore(page, join(folder, 'search-failure-state.json')); await page.goto('/'); await page.getByLabel('Add an existing repository').fill(origin); await page.getByRole('button', { name: 'Open', exact: true }).click(); await addSearchRepo(page, target);
  await page.locator('.repo-picker').click(); await page.locator('.repo-option-main').filter({ hasText: 'search-origin' }).click(); await page.getByRole('button', { name: /Search commits/ }).click(); const search = page.getByRole('region', { name: 'Commit search', exact: true });
  await page.getByLabel('Commit search scope', { exact: true }).selectOption('workspace'); await page.getByLabel('Search commit text, author or SHA', { exact: true }).fill('Distinct target needle'); await expect(search.locator('.commit-search-result')).toHaveCount(1);
  renameSync(target, moved); await search.locator('.commit-search-result').click(); await expect(search.getByRole('alert')).toContainText(/cannot change|cannot find|No such file|not.*repository/i); await expect(page.locator('.repo-picker')).toContainText('search-origin');
  await page.getByLabel('Search commit text, author or SHA', { exact: true }).fill('Stable search origin'); await expect(search).toContainText('Results are incomplete.'); await expect(search.locator('.commit-search-result')).toHaveCount(1); await expect(search.locator('.commit-search-result')).toContainText('search-origin');
  const bounds = await search.boundingBox(); expect(bounds!.x).toBeGreaterThanOrEqual(0); expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(981); await page.screenshot({ path: testInfo.outputPath('workspace-search-partial.png') });
  renameSync(moved, target); await search.getByRole('button', { name: 'Search', exact: true }).click(); await expect(search.getByText('Results are incomplete.', { exact: true })).toHaveCount(0); await page.keyboard.press('Escape'); await expect(page.getByRole('button', { name: /Search commits/ })).toBeFocused();
});

test('blocked merge leads to working changes without claiming a predicted merge', async ({ page }, testInfo) => {
  const repo = join(folder, 'blocked-merge'); mkdirSync(repo); git(repo, ['init', '-b', 'main']);
  writeFileSync(join(repo, 'file.txt'), 'base\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'Working changes']);
  git(repo, ['switch', '-c', 'feature']); writeFileSync(join(repo, 'feature.txt'), 'feature\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'Feature change']); const tip = git(repo, ['rev-parse', 'HEAD']); git(repo, ['switch', 'main']); writeFileSync(join(repo, 'file.txt'), 'keep my draft\n');
  const head = git(repo, ['rev-parse', 'HEAD']), index = readFileSync(join(repo, '.git/index'));
  await connectRealCore(page, join(folder, 'blocked-merge-state.json')); await page.goto('/'); await page.getByLabel('Add an existing repository').fill(repo); await page.getByRole('button', {name: 'Open', exact: true}).click();
  await page.locator(`button#commit-${tip}`).click({button: 'right'}); await page.getByRole('menuitem', {name: 'Merge into main…', exact: true}).click();
  const review = page.locator('.merge-start-review'); await expect(review).toContainText('Commit or preserve uncommitted work'); await expect(review).not.toContainText('Merge commit:'); await expect(review.getByRole('button', {name: 'Start merge', exact: true})).toBeDisabled();
  await page.screenshot({path: testInfo.outputPath('blocked-merge-review.png')}); await review.getByRole('button', {name: 'Review working changes', exact: true}).click(); await expect(review).toBeHidden(); await expect(page.getByLabel('Summary', {exact: true})).toBeVisible();
  expect(git(repo, ['rev-parse', 'HEAD'])).toBe(head); expect(readFileSync(join(repo, '.git/index'))).toEqual(index); expect(readFileSync(join(repo, 'file.txt'), 'utf8')).toBe('keep my draft\n');
});

test('large historical commits retain all files and load an exact late patch', async ({ page }, testInfo) => {
  const repo=join(folder,'large-history');mkdirSync(repo);git(repo,['init','-b','main']);
  writeFileSync(join(repo,'a-large.txt'),'large line content\n'.repeat(40000));for(let i=0;i<254;i++)writeFileSync(join(repo,`z-${String(i).padStart(3,'0')}.txt`),`late-file-${i}\n`);
  writeFileSync(join(repo,'z-binary.dat'),Buffer.from([0,255,1,2]));git(repo,['add','.']);git(repo,['commit','-m','Large historical comparison']);const head=git(repo,['rev-parse','HEAD']);
  const patchReads:string[]=[];await connectRealCore(page,join(folder,'large-history-state.json'),(command)=>{if(command==='historical_patch')patchReads.push(command);});await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();
  await expect(page.getByRole('button',{name:'View 256 changed files',exact:true})).toBeVisible();expect(await page.locator('.dock-files button').count()).toBeLessThan(40);await expect(page.locator('.dock-file-heading')).toContainText('+40000');
  const files=page.getByLabel('Filter commit files');
  await files.fill('Z-253.TXT');
  await expect(page.locator('.dock-files button')).toHaveCount(1);
  await expect(page.locator('.dock-files button')).toHaveAttribute('title','z-253.txt');
  await files.press('Escape');
  await expect(files).toHaveValue('');
  const firstFile=page.locator('.dock-files button').first();
  await firstFile.focus();
  await page.keyboard.press('PageDown');
  await expect(page.locator('.dock-files button:focus')).toHaveAttribute('title',/^z-/);
  await page.keyboard.press('PageUp');
  await expect(firstFile).toBeFocused();
  await page.keyboard.press('End');await expect(page.locator('.dock-files button[title="z-binary.dat"]')).toBeFocused();await page.keyboard.press('ArrowUp');await expect(page.locator('.dock-files button[title="z-253.txt"]')).toBeFocused();await page.keyboard.press('Home');await expect(page.locator('.dock-files button[title="a-large.txt"]')).toBeFocused();await page.keyboard.press('End');await page.keyboard.press('ArrowUp');await page.locator('.dock-files button').filter({hasText:'z-253.txt'}).click();await expect(page.locator('.dock-file-heading')).toContainText('z-253.txt');await expect(page.getByRole('region',{name:'After code',exact:true})).toContainText('late-file-253');await expect(page.getByRole('region',{name:'After code',exact:true})).not.toContainText('large line content');await expect(page.locator('.commit-diff-dock .notice')).toHaveCount(0);
  const readsBeforeCollapse=patchReads.length;
  await page.getByRole('button',{name:'Collapse diff',exact:true}).click();await expect(page.locator('.commit-diff-dock')).toHaveClass(/collapsed/);
  await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));expect(patchReads).toHaveLength(readsBeforeCollapse);
  await page.getByRole('button',{name:'Expand diff',exact:true}).click();await expect(page.locator('.dock-file-heading')).toContainText('z-253.txt');await expect(page.getByRole('region',{name:'After code',exact:true})).toContainText('late-file-253');expect(patchReads).toHaveLength(readsBeforeCollapse+1);
  await page.screenshot({path:testInfo.outputPath('complete-historical-file-list.png')});expect(git(repo,['rev-parse','HEAD'])).toBe(head);
});

test('English and Thai persist without translating repository data or losing a draft', async ({ page }, testInfo) => {
  await page.setViewportSize({width:1100,height:800});const repo=join(folder,'locale-project');mkdirSync(repo);git(repo,['init','-b','main']);writeFileSync(join(repo,'file.txt'),'Working changes\n');git(repo,['add','.']);git(repo,['commit','-m','Working changes']);writeFileSync(join(repo,'file.txt'),'Commit message\n');
  await connectRealCore(page,join(folder,'locale-state.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await expect(page.locator('.commit-row .subject')).toHaveText('Working changes');
  await page.locator('.working-row').click();await page.getByLabel('Summary',{exact:true}).fill('Keep this exact draft {0}');await page.getByLabel('Description',{exact:false}).fill('Description in my own language');
  await page.keyboard.press('Control+,');await page.getByLabel('Language',{exact:true}).selectOption('th');await expect(page.locator('html')).toHaveAttribute('lang','th');await page.keyboard.press('Escape');
  await expect(page.getByLabel('สรุป',{exact:true})).toHaveValue('Keep this exact draft {0}');await expect(page.getByLabel('รายละเอียด',{exact:false})).toHaveValue('Description in my own language');await expect(page.getByRole('button',{name:'ตรวจ commit',exact:true})).toBeDisabled();await expect(page.locator('.commit-row .subject')).toHaveText('Working changes');
  await expect(page.getByRole('region',{name:'โค้ดหลังเปลี่ยน',exact:true})).toContainText('Commit message');await page.screenshot({path:testInfo.outputPath('thai-working-changes.png')});
  await page.keyboard.press('Control+k');await expect(page.getByRole('region',{name:'ค้นหา commit',exact:true})).toBeVisible();await page.getByLabel('ขอบเขตค้นหา commit',{exact:true}).selectOption('workspace');await page.getByLabel('ค้นหาข้อความ commit ผู้เขียน หรือ SHA',{exact:true}).fill('Working changes');await expect(page.locator('.commit-search-result strong')).toHaveText('Working changes');await page.screenshot({path:testInfo.outputPath('thai-search.png')});await page.keyboard.press('Escape');
  await page.reload();await expect(page.locator('html')).toHaveAttribute('lang','th');await expect(page.locator('.working-row')).toContainText('งานที่เปลี่ยน');await page.keyboard.press('Control+,');await page.getByLabel('ภาษา',{exact:true}).selectOption('en');await page.keyboard.press('Escape');await expect(page.locator('html')).toHaveAttribute('lang','en');await expect(page.locator('.working-row')).toContainText('Working changes');
});

test('Thai local and remote branch reviews localize confirmation without checking out', async ({ page }, testInfo) => {
  test.setTimeout(120000);
  const writer=join(folder,'thai-branch-writer'),repo=join(folder,'thai-branch-local');mkdirSync(writer);git(writer,['init','-b','main']);writeFileSync(join(writer,'file.txt'),'base\n');git(writer,['add','.']);git(writer,['commit','-m','Keep repository message']);git(writer,['branch','feature/locale']);git(folder,['clone',writer,repo]);git(repo,['branch','local/preview']);
  const head=git(repo,['rev-parse','HEAD']);const index=readFileSync(join(repo,'.git/index'));
  await connectRealCore(page,join(folder,'thai-branch-state.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await expect(page.getByRole('button',{name:'Switch branch',exact:true})).toBeEnabled();
  await page.keyboard.press('Control+,');await page.getByLabel('Language',{exact:true}).selectOption('th');await page.keyboard.press('Escape');await page.getByRole('button',{name:'สลับ branch',exact:true}).click();await page.getByRole('button',{name:'เลือก branch local/preview',exact:true}).click();await expect(page.locator('.branch-preview .primary')).toHaveText('สลับไป local/preview');await page.keyboard.press('Escape');
  await page.getByRole('button',{name:'สลับ branch',exact:true}).click();await page.locator('.branch-scopes').getByRole('button',{name:/^Remote /}).click();await page.getByRole('button',{name:'เปิด remote origin/feature/locale',exact:true}).click();await expect(page.locator('.branch-preview .primary')).toHaveText('สร้างและเปิด feature/locale',{timeout:30000});await expect(page.locator('.branch-preview .primary')).toBeEnabled();await page.screenshot({path:testInfo.outputPath('thai-remote-branch-review.png')});await page.keyboard.press('Escape');
  await page.locator(`button#commit-${head}`).click({button:'right'});await page.getByRole('menuitem',{name:/^Fetch และเปิด origin\/feature\/locale/}).click();await expect(page.locator('.graph-actions .primary')).toHaveText('สร้างและเปิด feature/locale',{timeout:30000});await expect(page.locator('.graph-actions .primary')).toBeEnabled();await page.keyboard.press('Escape');
  expect(git(repo,['branch','--show-current'])).toBe('main');expect(git(repo,['rev-parse','HEAD'])).toBe(head);expect(readFileSync(join(repo,'.git/index'))).toEqual(index);
});

test('large stash loads selected files beyond the code budget and pops complete working and index contents',async({page},testInfo)=>{
 test.setTimeout(240000);const repo=join(folder,'large-stash-ui');mkdirSync(repo);git(repo,['init','-b','main']);writeFileSync(join(repo,'file.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Large stash base']);const head=git(repo,['rev-parse','HEAD']);const staged='staged start\n'+'staged line\n'.repeat(60000),working='working start\n'+'working line\n'.repeat(60000);writeFileSync(join(repo,'file.txt'),staged);git(repo,['add','file.txt']);writeFileSync(join(repo,'file.txt'),working);writeFileSync(join(repo,'zz-note.txt'),'last saved file\n');const index=readFileSync(join(repo,'.git/index'));
 await connectRealCore(page,join(folder,'large-stash-ui.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.locator('.working-stash-actions').getByRole('button',{name:'Stash…',exact:true}).click();const panel=page.locator('.stash-controls');await expect(panel).toContainText('The complete file list is included.');await expect(panel.getByRole('button',{name:'Stash on main',exact:true})).toBeEnabled({timeout:45000});await expect(page.getByText('This file preview is partial. The stash operation includes the complete reviewed scope.',{exact:true})).toBeVisible();await panel.locator('.stash-review-files').getByRole('button',{name:'zz-note.txt',exact:true}).click();await expect(page.getByRole('region',{name:'After code',exact:true})).toContainText('last saved file');await panel.getByText('Options and recovery',{exact:true}).click();await panel.getByRole('button',{name:'Saved index',exact:true}).click();await expect(page.getByText('This path has no changes in the selected saved version.',{exact:true})).toBeVisible();await panel.locator('.stash-review-files').getByRole('button',{name:'file.txt',exact:true}).click();await expect(page.getByRole('region',{name:'After code',exact:true})).toContainText('staged start');await panel.getByRole('button',{name:'Saved working tree',exact:true}).click();await expect(page.getByRole('region',{name:'After code',exact:true})).toContainText('working start');expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe(working);expect(readFileSync(join(repo,'.git/index'))).toEqual(index);await page.screenshot({path:testInfo.outputPath('large-stash-file-review.png')});await panel.getByRole('button',{name:'Stash on main',exact:true}).click();await expect(panel).toHaveCount(0,{timeout:45000});expect(git(repo,['status','--porcelain'])).toBe('');
 await page.locator('.working-stash-actions').getByRole('button',{name:'Pop…',exact:true}).click();await expect(panel.getByRole('button',{name:'Pop on main',exact:true})).toBeEnabled({timeout:45000});await panel.locator('.stash-review-files').getByRole('button',{name:'zz-note.txt',exact:true}).click();await expect(page.getByRole('region',{name:'After code',exact:true})).toContainText('last saved file');await panel.getByText('Options and recovery',{exact:true}).click();await panel.getByRole('checkbox',{name:'Restore the saved staging state',exact:true}).check();await panel.getByRole('button',{name:'Pop on main',exact:true}).click();await expect(panel).toHaveCount(0,{timeout:45000});expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe(working);expect(git(repo,['show',':file.txt'])).toBe(staged.trim());expect(readFileSync(join(repo,'zz-note.txt'),'utf8')).toBe('last saved file\n');expect(git(repo,['rev-parse','HEAD'])).toBe(head);expect(git(repo,['stash','list'])).toBe('');
});
test('stash advanced options retain saved staging, apply/drop and composer drafts', async ({ page }, testInfo) => {
  test.setTimeout(300000);
  const repo = join(folder, 'stash-roundtrip'); mkdirSync(repo); git(repo, ['init', '-b', 'main']); git(repo, ['config', 'core.hooksPath', '/dev/null']); writeFileSync(join(repo, 'file.txt'), 'base\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'Stash base']); const head = git(repo, ['rev-parse', 'HEAD']); writeFileSync(join(repo, 'file.txt'), 'staged version\n'); git(repo, ['add', 'file.txt']); writeFileSync(join(repo, 'file.txt'), 'working version\n'); writeFileSync(join(repo, 'new ภาษาไทย.txt'), 'saved untracked\n');
  await connectRealCore(page, join(folder, 'stash-roundtrip.json')); await page.goto('/'); await page.getByLabel('Add an existing repository').fill(repo); await page.getByRole('button', { name: 'Open', exact: true }).click(); await page.locator('.working-row').click(); await page.getByLabel('Summary', { exact: true }).fill('Keep my commit draft');
  const panel = page.locator('.stash-controls');
  const save = async () => { await page.locator('.working-stash-actions').getByRole('button', { name: 'Stash…', exact: true }).click(); await expect(panel.getByRole('button', { name: 'Stash on main', exact: true })).toBeEnabled({timeout:45000}); await expect(panel.locator('.stash-review-files')).toContainText('new ภาษาไทย.txt'); await panel.getByText('Options and recovery', { exact: true }).click(); await panel.getByRole('button', { name: 'Saved index', exact: true }).click(); await expect(page.getByRole('region', { name: 'After code', exact: true })).toContainText('staged version'); await panel.getByRole('button', { name: 'Saved working tree', exact: true }).click(); await expect(page.getByRole('region', { name: 'After code', exact: true })).toContainText('working version'); await page.screenshot({ path: testInfo.outputPath('stash-capture-review.png') }); await panel.getByRole('button', { name: 'Stash on main', exact: true }).click(); await expect(panel).toHaveCount(0, { timeout: 45000 }); await expect(page.getByLabel('Summary', { exact: true })).toHaveValue('Keep my commit draft'); };
  await save(); expect(git(repo, ['status', '--porcelain'])).toBe(''); await page.locator('.stash-graph-row').click(); await panel.getByText('Options and recovery', { exact: true }).click(); await panel.getByLabel('Keep the stash after restoring', { exact: true }).check(); await expect(panel.getByRole('button', { name: 'Apply on main', exact: true })).toBeEnabled({timeout:45000}); await panel.getByLabel('Restore the saved staging state', { exact: true }).check(); await panel.getByRole('button', { name: 'Apply on main', exact: true }).click(); await expect(panel).toHaveCount(0, { timeout: 45000 }); expect(git(repo, ['show', ':file.txt'])).toBe('staged version'); expect(readFileSync(join(repo, 'file.txt'), 'utf8')).toBe('working version\n');
  // Opening the menu and reviewing Drop must leave the saved entry untouched.
  const stashRow = page.locator('.stash-graph-row');
  await stashRow.focus();
  await page.keyboard.press('Shift+F10');
  const menu = page.getByRole('menu', { name: 'Stash actions' });
  await expect(menu.getByRole('menuitem')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(stashRow).toBeFocused();

  const stashOid = git(repo, ['rev-parse', 'refs/stash']);
  const indexBeforeDrop = readFileSync(join(repo, '.git/index'));
  await stashRow.click({ button: 'right' });
  await menu.getByRole('menuitem', { name: 'Remove saved stash…', exact: true }).click();
  const confirmDrop = panel.getByRole('button', { name: 'Remove saved stash', exact: true });
  await expect(confirmDrop).toBeEnabled({ timeout: 45000 });
  expect(git(repo, ['rev-parse', 'refs/stash'])).toBe(stashOid);
  await panel.getByText('Options and recovery', { exact: true }).click();
  const recovery = await panel.locator('.recovery-ref').innerText();
  await confirmDrop.click();
  await expect(panel).toHaveCount(0, { timeout: 45000 });
  expect(git(repo, ['stash', 'list'])).toBe('');
  expect(git(repo, ['rev-parse', recovery])).toBe(stashOid);
  expect(readFileSync(join(repo, '.git/index'))).toEqual(indexBeforeDrop);
  expect(readFileSync(join(repo, 'file.txt'), 'utf8')).toBe('working version\n');
  await save(); await page.locator('.working-stash-actions').getByRole('button', { name: 'Pop…', exact: true }).click(); await panel.getByText('Options and recovery', { exact: true }).click(); await panel.getByLabel('Restore the saved staging state', { exact: true }).check(); await panel.getByRole('button', { name: 'Pop on main', exact: true }).click(); await expect(panel).toHaveCount(0, { timeout: 45000 }); expect(git(repo, ['stash', 'list'])).toBe(''); expect(git(repo, ['rev-parse', 'HEAD'])).toBe(head); expect(git(repo, ['show', ':file.txt'])).toBe('staged version'); await expect(page.getByLabel('Summary', { exact: true })).toHaveValue('Keep my commit draft');
});

test('Thai conflicted stash pop opens the visual resolver and keeps saved recovery', async ({ page }, testInfo) => {
  test.setTimeout(180000); const repo = join(folder, 'stash-conflict'); mkdirSync(repo); git(repo, ['init', '-b', 'main']); writeFileSync(join(repo, 'file.txt'), 'base\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'Base']); writeFileSync(join(repo, 'file.txt'), 'saved version\n'); git(repo, ['stash', 'push', '-m', 'External saved work']); const saved = git(repo, ['rev-parse', 'refs/stash']); writeFileSync(join(repo, 'file.txt'), 'destination version\n'); git(repo, ['commit', '-am', 'Destination']); const head = git(repo, ['rev-parse', 'HEAD']);
  await connectRealCore(page, join(folder, 'stash-conflict.json')); await page.goto('/'); await page.getByLabel('Add an existing repository').fill(repo); await page.getByRole('button', { name: 'Open', exact: true }).click(); await page.keyboard.press('Control+,'); await page.getByLabel('Language', { exact: true }).selectOption('th'); await page.keyboard.press('Escape'); await page.locator('.stash-graph-row').click(); const panel = page.locator('.stash-controls'); await expect(panel.getByRole('button', { name: 'นำ stash กลับลง main', exact: true })).toBeEnabled({timeout:45000}); await panel.getByText('ตัวเลือกและการกู้คืน', { exact: true }).click(); await expect(panel.getByLabel('คืนสถานะ staging ที่บันทึกไว้', { exact: true })).not.toBeChecked(); const recovery = await panel.locator('.recovery-ref').innerText(); await panel.getByRole('button', { name: 'นำ stash กลับลง main', exact: true }).click(); await expect(page.locator('.merge-detail')).toBeVisible({timeout:45000}); expect(git(repo, ['rev-parse', 'refs/stash'])).toBe(saved); expect(git(repo, ['rev-parse', 'HEAD'])).toBe(head); expect(git(repo, ['ls-files', '--unmerged'])).not.toBe(''); expect(git(repo, ['cat-file', '-t', recovery])).toBe('commit'); await page.screenshot({ path: testInfo.outputPath('thai-stash-conflict-retained.png') }); await expect(page.getByLabel('ตัวแก้ไข conflict',{exact:true})).toBeVisible(); await page.getByRole('checkbox',{name:'ใช้ข้อความฝั่งที่นำเข้าในจุดนี้',exact:true}).check(); await page.getByRole('button',{name:'ตรวจผลที่แก้ไข',exact:true}).click(); await page.getByRole('button',{name:'ใช้ผลการแก้ conflict',exact:true}).click(); await expect(page.locator('.working-detail')).not.toHaveClass(/merge-detail/); expect(git(repo,['ls-files','--unmerged'])).toBe(''); expect(git(repo,['show',':file.txt'])).toBe('saved version'); expect(git(repo,['rev-parse','refs/stash'])).toBe(saved);
});

test('graph creates a reviewed worktree and opens it without disturbing source drafts', async ({ page }, testInfo) => {
  test.setTimeout(180000);
  const source = join(folder, 'worktree-source'); const target = join(folder, 'งาน-worktree');
  mkdirSync(source); git(source, ['init', '-b', 'main']); writeFileSync(join(source, 'file.txt'), 'base\n'); git(source, ['add', '.']); git(source, ['commit', '-m', 'Worktree source commit']); git(source, ['config', 'core.hooksPath', '/dev/null']);
  writeFileSync(join(source, 'file.txt'), 'staged\n'); git(source, ['add', '.']); writeFileSync(join(source, 'file.txt'), 'working\n');
  const index = readFileSync(join(source, '.git/index')); const head = git(source, ['rev-parse', 'HEAD']);
  await connectRealCore(page, join(folder, 'worktree-ui-state.json')); await page.goto('/');
  await page.getByLabel('Add an existing repository').fill(source); await page.getByRole('button', { name: 'Open', exact: true }).click();
  await page.locator('.working-row').click(); await page.getByLabel('Summary', { exact: true }).fill('Keep my source draft');
  await page.getByRole('button', { name: /Worktree source commit/ }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Create worktree here…', exact: true }).click();
  await page.getByLabel('Branch name', { exact: true }).fill('feature/worktree'); await page.getByLabel('New folder (absolute path)').fill(target);
  await page.getByRole('button', { name: 'Review worktree', exact: true }).click();
  await expect(page.getByText('1 path checked out into a separate folder.', { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('worktree-create-review.png') });
  expect(git(source, ['worktree', 'list', '--porcelain'])).not.toContain('feature/worktree');
  await page.getByRole('button', { name: 'Create worktree', exact: true }).click();
  await expect(page.getByText('Worktree created; open it from Related repositories', { exact: true })).toBeVisible({ timeout: 45000 });
  expect(git(source, ['branch', '--show-current'])).toBe('main'); expect(git(source, ['rev-parse', 'HEAD'])).toBe(head); expect(readFileSync(join(source, '.git/index'))).toEqual(index);
  expect(readFileSync(join(source, 'file.txt'), 'utf8')).toBe('working\n'); expect(git(target, ['rev-parse', 'HEAD'])).toBe(head); expect(readFileSync(join(target, 'file.txt'), 'utf8')).toBe('base\n');
  await page.locator('.working-row').click(); await expect(page.getByLabel('Summary', { exact: true })).toHaveValue('Keep my source draft');
  await page.keyboard.press('Control+o');
  await page.locator('.related').getByRole('button', { name: /feature\/worktree/ }).click();
  await expect(page.getByText('Working tree clean', { exact: true })).toBeVisible();
  await expect(page.locator('.branch-current')).toContainText('feature/worktree');
});

test('Thai worktree creation blocks an occupied branch and stale destination', async ({ page }, testInfo) => {
  test.setTimeout(180000);
  const source = join(folder, 'worktree-th-source'); const target = join(folder, 'worktree-th-target');
  mkdirSync(source); git(source, ['init', '-b', 'main']); writeFileSync(join(source, 'file.txt'), 'base\n'); git(source, ['add', '.']); git(source, ['commit', '-m', 'Thai worktree source']); git(source, ['config', 'core.hooksPath', '/dev/null']);
  await connectRealCore(page, join(folder, 'worktree-th-state.json'));
  await page.addInitScript(() => localStorage.setItem('gitnova.locale', 'th'));
  await page.goto('/');
  await page.getByLabel('เพิ่ม repository ที่มีอยู่').fill(source); await page.getByRole('button', { name: 'เปิด', exact: true }).click();
  await page.getByRole('button', { name: /Thai worktree source/ }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'สร้าง worktree ที่นี่…', exact: true }).click();
  await page.getByLabel('เช็คเอาต์ในโฟลเดอร์ใหม่').selectOption('existingBranch'); await page.getByLabel('โฟลเดอร์ใหม่ (พาธแบบเต็ม)').fill(target);
  await page.getByRole('button', { name: 'ตรวจทาน worktree', exact: true }).click();
  await expect(page.getByText('Branch นี้ถูกเช็คเอาต์ใน worktree อื่นแล้ว เลือก branch อื่นหรือ detached HEAD', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'สร้าง worktree', exact: true })).toBeDisabled();
  await page.screenshot({ path: testInfo.outputPath('thai-worktree-occupied.png') });
  await page.getByRole('button', { name: 'กลับ', exact: true }).click();
  await page.getByLabel('เช็คเอาต์ในโฟลเดอร์ใหม่').selectOption('detached'); await page.getByRole('button', { name: 'ตรวจทาน worktree', exact: true }).click();
  await expect(page.getByRole('button', { name: 'สร้าง worktree', exact: true })).toBeEnabled();
  mkdirSync(target); writeFileSync(join(target, 'keep.txt'), 'external work\n');
  await page.getByRole('button', { name: 'สร้าง worktree', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'ปลายทาง worktree, branch หรือคลังเปลี่ยนไป' }).first()).toBeVisible();
  expect(readFileSync(join(target, 'keep.txt'), 'utf8')).toBe('external work\n');
  expect(git(source, ['worktree', 'list', '--porcelain'])).not.toContain(target);
});

test('saved work appears at each base in the graph and opens stash actions without checkout', async ({ page }, testInfo) => {
  test.setTimeout(120000);
  const repo = join(folder, 'stash-graph-source'); mkdirSync(repo); git(repo, ['init', '-b', 'main']); git(repo, ['config', 'core.hooksPath', '/dev/null']);
  writeFileSync(join(repo, 'file.txt'), 'base\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'Stash graph base']); const firstBase = git(repo, ['rev-parse', 'HEAD']);
  writeFileSync(join(repo, 'file.txt'), 'first saved version\n'); git(repo, ['stash', 'push', '-m', 'First graph saved work']);
  writeFileSync(join(repo, 'second.txt'), 'second base\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'Another graph base']); const head = git(repo, ['rev-parse', 'HEAD']);
  writeFileSync(join(repo, 'file.txt'), 'second saved version\n'); git(repo, ['stash', 'push', '-m', 'Second graph saved work']);
  await connectRealCore(page, join(folder, 'stash-graph-state.json')); await page.goto('/'); await page.getByLabel('Add an existing repository').fill(repo); await page.getByRole('button', { name: 'Open', exact: true }).click();
  const saved = page.locator('.stash-graph-row'); await expect(saved).toHaveCount(2); await expect(saved.nth(0)).toHaveAttribute('data-base-oid', head); await expect(saved.nth(1)).toHaveAttribute('data-base-oid', firstBase);
  await expect(page.locator('.commit-row:not(.stash-graph-row)')).toHaveCount(2);
  await saved.nth(1).locator('.graph-mark').dblclick(); await expect(page.getByLabel('Stashes', { exact: true })).toBeVisible(); await expect(page.getByLabel('Commit actions', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('Stash review', { exact: true })).toContainText('first saved version');
  await page.screenshot({ path: testInfo.outputPath('saved-work-in-graph.png') });
  expect(git(repo, ['branch', '--show-current'])).toBe('main'); expect(git(repo, ['rev-parse', 'HEAD'])).toBe(head);
  await page.getByText('Options and recovery', { exact: true }).click(); await page.getByLabel('Keep the stash after restoring', { exact: true }).check(); await page.getByRole('button', { name: 'Apply on main', exact: true }).click(); await expect(page.getByText('Stash applied; saved entry retained', { exact: true }).first()).toBeVisible();
  expect(readFileSync(join(repo, 'file.txt'), 'utf8')).toBe('first saved version\n'); expect(git(repo, ['stash', 'list']).split('\n')).toHaveLength(2);
  await page.keyboard.press('Control+k'); await page.getByLabel('Search commit text, author or SHA', { exact: true }).fill('Stash graph base'); await page.locator('.commit-search-result').filter({ hasText: 'Stash graph base' }).click(); await expect(page.locator(`button#commit-${firstBase}`)).toHaveAttribute('aria-pressed', 'true'); await expect(page.locator(`button#commit-${firstBase}`)).toBeVisible(); expect(git(repo, ['rev-parse', 'HEAD'])).toBe(head);
});

test('large merge review finishes and blocked repeat start returns to the pending operation', async ({ page }, testInfo) => {
  test.setTimeout(180000);
  const repo = join(folder, 'large-merge-ui'); mkdirSync(repo); git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.name', 'GitNova Test']); git(repo, ['config', 'user.email', 'test@example.invalid']); git(repo, ['config', 'commit.gpgsign', 'false']); git(repo, ['config', 'core.hooksPath', '/dev/null']);
  writeFileSync(join(repo, 'file.txt'), 'base\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'Large merge base']); git(repo, ['switch', '-c', 'feature/large']);
  writeFileSync(join(repo, 'large.bin'), Buffer.alloc(17 * 1024 * 1024)); writeFileSync(join(repo, 'large.txt'), 'Large staged code preview line with known fixture content\n'.repeat(16000)); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'Large merge incoming']); const incoming = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['switch', 'main']); writeFileSync(join(repo, 'main.txt'), 'main\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'Independent main commit']); const original = git(repo, ['rev-parse', 'HEAD']);
  await connectRealCore(page, join(folder, 'large-merge-ui-state.json')); await page.goto('/'); await page.getByLabel('Add an existing repository').fill(repo); await page.getByRole('button', { name: 'Open', exact: true }).click();
  const row = page.locator(`button#commit-${incoming}`); await row.click({ button: 'right' }); await page.getByRole('menuitem', { name: 'Merge into main…', exact: true }).click(); await page.getByRole('button', { name: 'Start merge', exact: true }).click();
  await expect(page.getByLabel('Merge working changes', { exact: true })).toBeVisible({timeout:45000}); await expect(page.locator('.status-line')).toContainText('Operation pending · 2 changed paths');
  await row.click({ button: 'right' }); await page.getByRole('menuitem', { name: 'Merge into main…', exact: true }).click(); await page.getByRole('button', { name: 'Review current operation', exact: true }).click(); await expect(page.getByLabel('Merge working changes', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Review merge commit', exact: true }).click(); await expect(page.getByText('The full staged tree is selected. Code preview is partial; select files to inspect their patches.', { exact: true })).toBeVisible();
  await page.locator('.merge-detail .changed-file').filter({ hasText: 'large.txt' }).click();
  await expect(page.getByLabel('Merge diff', { exact: true })).toContainText('Large staged code preview line with known fixture content');
  await page.screenshot({ path: testInfo.outputPath('large-merge-ready-to-finish.png') });
  await page.getByRole('button', { name: 'Finish merge', exact: true }).click();
  await expect(page.getByText('Working tree clean', { exact: true })).toBeVisible({ timeout: 45000 });
  expect(git(repo, ['show', '-s', '--format=%P', 'HEAD'])).toBe(`${original} ${incoming}`); expect(git(repo, ['status', '--porcelain'])).toBe('');
});

test('interrupted owned merge closes its session record after review while preserving new work', async ({ page }, testInfo) => {
  test.setTimeout(120000);
  const repo = join(folder, 'interrupted-merge-ui'); mkdirSync(repo); git(repo, ['init', '-b', 'main']);
  for (const [key, value] of [['user.name', 'GitNova Test'], ['user.email', 'test@example.invalid'], ['commit.gpgsign', 'false'], ['core.hooksPath', '/dev/null']]) git(repo, ['config', key, value]);
  writeFileSync(join(repo, 'base.txt'), 'base\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'Interrupted base']); git(repo, ['switch', '-c', 'feature/session']); writeFileSync(join(repo, 'incoming.txt'), 'incoming\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'Interrupted incoming']); const incoming = git(repo, ['rev-parse', 'HEAD']); git(repo, ['switch', 'main']); writeFileSync(join(repo, 'main.txt'), 'main\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'Interrupted main']); const original = git(repo, ['rev-parse', 'HEAD']);
  await connectRealCore(page, join(folder, 'interrupted-merge-state.json')); await page.goto('/'); await page.getByLabel('Add an existing repository').fill(repo); await page.getByRole('button', { name: 'Open', exact: true }).click(); await page.locator(`button#commit-${incoming}`).click({ button: 'right' }); await page.getByRole('menuitem', { name: 'Merge into main…', exact: true }).click(); await page.getByRole('button', { name: 'Start merge', exact: true }).click(); await expect(page.getByLabel('Merge working changes', { exact: true })).toBeVisible({timeout:45000});
  git(repo, ['merge', '--abort']);git(repo,['commit','--allow-empty','-m','Continued after external recovery']);const continued=git(repo,['rev-parse','HEAD']);const bare=join(folder,'interrupted-merge-upstream.git');git(folder,['init','--bare',bare]);git(repo,['remote','add','origin',bare]);git(repo,['push','-u','origin','main']);const tree=git(repo,['rev-parse','HEAD^{tree}']);const first=git(repo,['commit-tree',tree,'-p',continued,'-m','Remote work one']);const second=git(repo,['commit-tree',tree,'-p',first,'-m','Remote work two']);git(repo,['push','origin',`${second}:refs/heads/main`]); writeFileSync(join(repo, 'base.txt'), 'new staged\n'); git(repo, ['add', 'base.txt']); writeFileSync(join(repo, 'base.txt'), 'new working\n'); const index = readFileSync(join(repo, '.git/index'));
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();await page.locator(`button#commit-${continued}`).click();await expect(page.locator('.sync-pull')).toBeDisabled();await page.getByRole('button',{name:'Inspect current operation',exact:true}).click(); await expect(page.getByRole('button', { name: 'Review session cleanup…', exact: true })).toBeEnabled(); await page.getByRole('button', { name: 'Review session cleanup…', exact: true }).click(); await expect(page.getByText('Closes only the saved GitNova session record. Current files, staged content, branch and recovery refs stay in place; the session metadata is archived.', { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('interrupted-session-cleanup-review.png') });
  await page.getByRole('button', { name: 'Close session & keep work', exact: true }).click(); await expect(page.getByText('Interrupted session closed; files, staging and recovery refs preserved', { exact: true })).toBeVisible();
  expect(continued).not.toBe(original);expect(git(repo, ['rev-parse', 'HEAD'])).toBe(continued);await expect(page.locator('.sync-pull')).toBeEnabled();await expect(page.getByRole('button',{name:'Inspect current operation',exact:true})).toHaveCount(0); expect(readFileSync(join(repo, '.git/index'))).toEqual(index); expect(readFileSync(join(repo, 'base.txt'), 'utf8')).toBe('new working\n'); expect(git(repo, ['show', ':base.txt'])).toBe('new staged');
});

test('direct main stash pops onto develop and reserved graph lanes avoid the neighboring main branch', async ({ page }, testInfo) => {
  test.setTimeout(240000);
  const datedCommit = (repo: string, subject: string, day: number) => execFileSync('git', ['-C', repo, '-c', 'user.name=GitNova Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-m', subject], { env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_COMMITTER_DATE: `2026-01-0${day}T12:00:00Z`, GIT_AUTHOR_DATE: `2026-01-0${day}T12:00:00Z` } });
  const repo = join(folder, 'direct-cross-branch-stash'); mkdirSync(repo); git(repo, ['init', '-b', 'main']); git(repo, ['config', 'core.hooksPath', '/dev/null']); writeFileSync(join(repo, 'file.txt'), 'base\n'); writeFileSync(join(repo, '.gitignore'), 'ignored.txt\n'); git(repo, ['add', '.']); datedCommit(repo, 'Shared base', 1);
  git(repo, ['switch', '-c', 'develop']); writeFileSync(join(repo, 'develop-only.txt'), 'develop tip\n'); git(repo, ['add', '.']); datedCommit(repo, 'Develop progress', 2); const develop = git(repo, ['rev-parse', 'HEAD']); git(repo, ['switch', 'main']); writeFileSync(join(repo, 'main-only.txt'), 'main tip\n'); git(repo, ['add', '.']); datedCommit(repo, 'Main progress', 3); const main = git(repo, ['rev-parse', 'HEAD']);
  writeFileSync(join(repo, 'file.txt'), 'saved on main\n'); writeFileSync(join(repo, 'new ภาษาไทย.txt'), 'new saved work\n'); writeFileSync(join(repo, 'ignored.txt'), 'keep ignored\n');
  await connectRealCore(page, join(folder, 'direct-cross-branch.json')); await page.goto('/'); await page.getByLabel('Add an existing repository').fill(repo); await page.getByRole('button', { name: 'Open', exact: true }).click();
  const actions = page.getByRole('group', { name: 'Save and restore work', exact: true }); const panel = page.locator('.stash-controls');
  await actions.getByRole('button', { name: 'Stash…', exact: true }).click(); await expect(panel.getByRole('button', { name: 'Stash on main', exact: true })).toBeEnabled({ timeout: 45000 }); await expect(panel.getByLabel('Stash files')).toContainText('new ภาษาไทย.txt'); await expect(panel.locator('.recovery-ref')).toBeHidden(); await panel.getByRole('button', { name: 'Stash on main', exact: true }).click(); await expect(panel).toHaveCount(0, { timeout: 45000 });
  const switcher = page.getByRole('button', { name: 'Switch branch', exact: true }); await switcher.click(); await page.getByRole('button', { name: 'Select branch develop', exact: true }).click(); await page.getByRole('button', { name: 'Switch to develop', exact: true }).click(); await expect(switcher).toContainText('develop');
  await actions.getByRole('button', { name: 'Pop…', exact: true }).click(); await expect(panel.getByRole('button', { name: 'Pop on develop', exact: true })).toBeEnabled(); await expect(panel.locator('.stash-destination')).toContainText('On main:'); await expect(panel.locator('.recovery-ref')).toBeHidden(); await page.screenshot({ path: testInfo.outputPath('pop-main-stash-onto-develop.png') }); await panel.getByRole('button', { name: 'Pop on develop', exact: true }).click(); await expect(panel).toHaveCount(0, { timeout: 45000 });
  expect(git(repo, ['branch', '--show-current'])).toBe('develop'); expect(git(repo, ['rev-parse', 'main'])).toBe(main); expect(git(repo, ['rev-parse', 'HEAD'])).toBe(develop); expect(readFileSync(join(repo, 'file.txt'), 'utf8')).toBe('saved on main\n'); expect(readFileSync(join(repo, 'new ภาษาไทย.txt'), 'utf8')).toBe('new saved work\n'); expect(readFileSync(join(repo, 'develop-only.txt'), 'utf8')).toBe('develop tip\n'); expect(readFileSync(join(repo, 'ignored.txt'), 'utf8')).toBe('keep ignored\n'); expect(git(repo, ['stash', 'list'])).toBe(''); expect(git(repo, ['diff', '--cached', '--name-only'])).toBe('');
  await actions.getByRole('button', { name: 'Stash…', exact: true }).click(); await panel.getByRole('button', { name: 'Stash on develop', exact: true }).click(); await expect(panel).toHaveCount(0, { timeout: 45000 });
  const marker = page.locator('.stash-mark'); await expect(marker).toHaveCount(1); expect(await marker.evaluate(svg => { const rect = svg.querySelector('rect')!; const center = Number(rect.getAttribute('x')) + Number(rect.getAttribute('width')) / 2; const lines = [...svg.querySelectorAll('path')].filter(path => path.getAttribute('stroke') !== '#e5b35c' && !path.getAttribute('stroke')?.includes('graph-stash')); return lines.length > 0 && lines.every(path => Math.abs(path.getPointAtLength(0).x - center) >= 20); })).toBe(true);
  const graphDivider=page.getByRole('separator',{name:'Resize Graph column',exact:true});await graphDivider.focus();await page.keyboard.press('ArrowLeft');await page.keyboard.press('ArrowLeft');
  expect(await marker.evaluate(svg=>{const rect=svg.querySelector('rect')!;const center=Number(rect.getAttribute('x'))+5;return [...svg.querySelectorAll('path')].filter(path=>!path.getAttribute('stroke')?.includes('graph-stash')).every(path=>Math.abs(path.getPointAtLength(0).x-center)>=12);})).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('stash-reserved-lane-beside-main.png') }); await actions.getByRole('button', { name: 'Pop…', exact: true }).click(); await panel.getByRole('button', { name: 'Pop on develop', exact: true }).click(); await expect(panel).toHaveCount(0, { timeout: 45000 }); expect(git(repo, ['stash', 'list'])).toBe('');
});

test('packed stash metadata offers explicit apply-and-retain when pop removal is unsupported', async ({ page }) => {
  test.setTimeout(90000); const repo = join(folder, 'packed-stash-ui'); mkdirSync(repo); git(repo, ['init', '-b', 'main']); git(repo, ['config', 'core.hooksPath', '/dev/null']); writeFileSync(join(repo, 'file.txt'), 'base\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'Packed stash base']); writeFileSync(join(repo, 'file.txt'), 'saved packed work\n'); git(repo, ['stash', 'push', '-m', 'Packed saved work']); const saved = git(repo, ['rev-parse', 'refs/stash']); git(repo, ['pack-refs', '--all', '--prune']);
  await connectRealCore(page, join(folder, 'packed-stash-ui.json')); await page.goto('/'); await page.getByLabel('Add an existing repository').fill(repo); await page.getByRole('button', { name: 'Open', exact: true }).click(); await page.locator('.working-stash-actions').getByRole('button', { name: 'Pop…', exact: true }).click(); const panel = page.locator('.stash-controls'); await panel.getByRole('button', { name: 'Restore and keep stash', exact: true }).click(); await panel.getByRole('button', { name: 'Apply on main', exact: true }).click(); await expect(panel).toHaveCount(0, { timeout: 45000 }); expect(readFileSync(join(repo, 'file.txt'), 'utf8')).toBe('saved packed work\n'); expect(git(repo, ['rev-parse', 'refs/stash'])).toBe(saved);
});


test('reviewed worktree removal preserves source drafts and cleans registered workspace entries', async ({ page }, testInfo) => {
  test.setTimeout(180000);
  const repo = join(folder, 'remove-worktree-source'); const linked = join(folder, 'remove-worktree-target'); mkdirSync(repo); git(repo, ['init', '-b', 'main']); git(repo, ['config', 'core.hooksPath', '/dev/null']); writeFileSync(join(repo, 'file.txt'), 'base\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'Worktree removal base']); const head = git(repo, ['rev-parse', 'HEAD']); git(repo, ['worktree', 'add', '-b', 'topic', linked]); writeFileSync(join(repo, 'file.txt'), 'source work stays\n');
  await connectRealCore(page, join(folder, 'worktree-remove-state.json')); await page.goto('/'); await page.getByLabel('Add an existing repository').fill(linked); await page.getByRole('button', { name: 'Open', exact: true }).click(); await expect(page.locator('.commit-row')).toHaveCount(1);
  await page.keyboard.press('Control+o'); await page.getByLabel('Add an existing repository').fill(repo); await page.getByRole('button', { name: 'Open', exact: true }).click(); await page.locator('.working-row').click(); await page.getByLabel('Summary', { exact: true }).fill('Keep draft while removing another checkout');
  await page.keyboard.press('Control+o'); const entry = page.locator('.worktree-entry').filter({ has: page.locator('small', { hasText: pathLabel(linked) }) }); await entry.getByRole('button', { name: 'Remove worktree…', exact: true }).click(); const review = entry.getByRole('region', { name: 'Review worktree removal', exact: true }); await expect(review.getByRole('button', { name: 'Remove checkout', exact: true })).toBeEnabled(); await expect(review).toContainText('My workspace / remove-worktree-target'); await review.getByText('Recovery details', { exact: true }).click(); const recovery = await review.locator('.worktree-recovery').innerText(); expect(existsSync(linked)).toBe(true); await page.screenshot({ path: testInfo.outputPath('worktree-removal-review.png') });
  await review.getByRole('button', { name: 'Cancel', exact: true }).click(); expect(existsSync(linked)).toBe(true); await entry.getByRole('button', { name: 'Remove worktree…', exact: true }).click(); const confirmed = entry.getByRole('region', { name: 'Review worktree removal', exact: true }); await expect(confirmed.getByRole('button', { name: 'Remove checkout', exact: true })).toBeEnabled(); await confirmed.getByText('Recovery details', { exact: true }).click(); const confirmedRecovery = await confirmed.locator('.worktree-recovery').innerText(); expect(confirmedRecovery).not.toBe(recovery);
  await confirmed.getByRole('button', { name: 'Remove checkout', exact: true }).click(); await expect(page.getByText('Linked worktree removed; branch and commit retained for recovery', { exact: true })).toBeVisible({ timeout: 45000 }); await expect(entry).toHaveCount(0); expect(existsSync(linked)).toBe(false); expect(git(repo, ['rev-parse', 'topic'])).toBe(head); expect(git(repo, ['rev-parse', confirmedRecovery])).toBe(head); expect(readFileSync(join(repo, 'file.txt'), 'utf8')).toBe('source work stays\n');
  await expect(page.locator('.repo-option')).toHaveCount(1); await page.keyboard.press('Escape'); await expect(page.getByLabel('Summary', { exact: true })).toHaveValue('Keep draft while removing another checkout'); await expect(page.getByRole('button', { name: 'Switch branch', exact: true })).toContainText('main');
});

test('worktree removal explains ignored files and stale reviews without deleting local work', async ({ page }, testInfo) => {
  test.setTimeout(180000); const repo = join(folder, 'blocked-worktree-source'); const linked = join(folder, 'blocked-worktree-target'); mkdirSync(repo); git(repo, ['init', '-b', 'main']); git(repo, ['config', 'core.hooksPath', '/dev/null']); writeFileSync(join(repo, 'file.txt'), 'base\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'Safe removal base']); git(repo, ['worktree', 'add', '-b', 'topic', linked]); writeFileSync(join(repo, '.git/info/exclude'), 'ignored.txt\n'); writeFileSync(join(linked, 'ignored.txt'), 'keep ignored work\n');
  await connectRealCore(page, join(folder, 'worktree-remove-blocked.json')); await page.goto('/'); await page.getByLabel('Add an existing repository').fill(repo); await page.getByRole('button', { name: 'Open', exact: true }).click(); await expect(page.locator('.commit-row')).toHaveCount(1); await page.keyboard.press('Control+o'); const entry = page.locator('.worktree-entry').filter({ has: page.locator('small', { hasText: pathLabel(linked) }) }); await entry.getByRole('button', { name: 'Remove worktree…', exact: true }).click(); const review = entry.getByRole('region', { name: 'Review worktree removal', exact: true }); await expect(review).toContainText('Ignored files are still local work.'); await expect(review.getByRole('button', { name: 'Remove checkout', exact: true })).toBeDisabled(); await page.screenshot({ path: testInfo.outputPath('worktree-removal-ignored-files.png') });
  await review.getByRole('button', { name: 'Cancel', exact: true }).click(); rmSync(join(linked, 'ignored.txt')); await entry.getByRole('button', { name: 'Remove worktree…', exact: true }).click(); await expect(review.getByRole('button', { name: 'Remove checkout', exact: true })).toBeEnabled(); writeFileSync(join(linked, 'file.txt'), 'edited after review\n'); await review.getByRole('button', { name: 'Remove checkout', exact: true }).click(); await expect(entry.getByRole('alert')).toContainText('Review removal again.'); expect(readFileSync(join(linked, 'file.txt'), 'utf8')).toBe('edited after review\n'); expect(existsSync(linked)).toBe(true);
});

test('Thai removal review retains detached unpublished commits and original paths', async ({ page }, testInfo) => {
  test.setTimeout(180000); const repo = join(folder, 'thai-worktree-source'); const linked = join(folder, 'งาน แยก'); mkdirSync(repo); git(repo, ['init', '-b', 'main']); git(repo, ['config', 'core.hooksPath', '/dev/null']); writeFileSync(join(repo, 'file.txt'), 'base\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'Thai worktree base']); git(repo, ['worktree', 'add', '--detach', linked]); writeFileSync(join(linked, 'file.txt'), 'detached unpublished\n'); git(linked, ['add', '.']); git(linked, ['commit', '-m', 'Detached unpublished งาน']); const head = git(linked, ['rev-parse', 'HEAD']);
  await connectRealCore(page, join(folder, 'thai-worktree-remove.json')); await page.addInitScript(() => localStorage.setItem('gitnova.locale', 'th')); await page.goto('/'); await page.getByLabel('เพิ่ม repository ที่มีอยู่').fill(repo); await page.getByRole('button', { name: 'เปิด', exact: true }).click(); await expect(page.locator('.commit-row')).toHaveCount(1); await page.keyboard.press('Control+o'); const entry = page.locator('.worktree-entry').filter({ has: page.locator('small', { hasText: pathLabel(linked) }) }); await entry.getByRole('button', { name: 'ลบ worktree…', exact: true }).click(); const review = entry.getByRole('region', { name: 'ตรวจสอบการลบ worktree', exact: true }); await expect(review.getByRole('button', { name: 'ลบ checkout', exact: true })).toBeEnabled(); await expect(review).toContainText(linked); await review.getByText('รายละเอียดการกู้คืน', { exact: true }).click(); const recovery = await review.locator('.worktree-recovery').innerText(); await page.screenshot({ path: testInfo.outputPath('worktree-removal-thai-detached.png') }); await review.getByRole('button', { name: 'ลบ checkout', exact: true }).click(); await expect(page.getByText('ลบ linked worktree แล้ว โดยเก็บ branch และ commit ไว้สำหรับกู้คืน', { exact: true })).toBeVisible({ timeout: 45000 }); expect(existsSync(linked)).toBe(false); expect(git(repo, ['rev-parse', recovery])).toBe(head); expect(git(repo, ['show', `${recovery}:file.txt`])).toBe('detached unpublished');
});

test('discard all previews explicit files and retains recovery and composer draft', async ({ page }, testInfo) => {
  test.setTimeout(180000); const repo=join(folder,'discard-all-ui');mkdirSync(repo);git(repo,['init','-b','main']);git(repo,['config','core.hooksPath','/dev/null']);writeFileSync(join(repo,'file.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Discard UI base']);const head=git(repo,['rev-parse','HEAD']);writeFileSync(join(repo,'file.txt'),'staged\n');git(repo,['add','.']);writeFileSync(join(repo,'file.txt'),'working\n');writeFileSync(join(repo,'new.txt'),'untracked valuable\n');writeFileSync(join(repo,'keep.txt'),'keep unselected\n');
  await connectRealCore(page,join(folder,'discard-all-ui.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.locator('.working-row').click();await page.getByLabel('Summary',{exact:true}).fill('Keep this exact draft');await page.getByRole('button',{name:'Discard changes…',exact:true}).click();const review=page.getByRole('region',{name:'Review discard',exact:true});await expect(review.getByRole('button',{name:'Discard 3 files',exact:true})).toBeEnabled();
  await page.evaluate(() => { const bridge=(window as unknown as {__TAURI_INTERNALS__:{invoke:(command:string,args:unknown)=>Promise<unknown>}}).__TAURI_INTERNALS__; const invoke=bridge.invoke.bind(bridge); bridge.invoke=async (command,args) => { const result=await invoke(command,args); if(command==='preview_discard') await new Promise(resolve=>setTimeout(resolve,1200)); return result; }; });
  await review.getByLabel('Discard keep.txt',{exact:true}).uncheck();await expect(review.getByRole('button',{name:'Discard 2 files',exact:true})).toBeDisabled();await expect(review.getByRole('button',{name:'Discard 2 files',exact:true})).toBeEnabled();await page.screenshot({path:testInfo.outputPath('discard-selected-review.png')});
  await review.getByRole('button',{name:'Cancel',exact:true}).click();expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('working\n');expect(existsSync(join(repo,'new.txt'))).toBe(true);await expect(page.getByLabel('Summary',{exact:true})).toHaveValue('Keep this exact draft');
  await page.getByRole('button',{name:'Discard changes…',exact:true}).click();await review.getByLabel('Discard keep.txt',{exact:true}).uncheck();await expect(review.getByRole('button',{name:'Discard 2 files',exact:true})).toBeEnabled();await review.getByRole('button',{name:'Discard 2 files',exact:true}).click();await expect(page.getByText('Selected changes discarded; original content saved for recovery',{exact:true})).toBeVisible({timeout:45000});await expect(review).toHaveCount(0);await expect(page.getByLabel('Summary',{exact:true})).toHaveValue('Keep this exact draft');expect(git(repo,['rev-parse','HEAD'])).toBe(head);expect(git(repo,['show',':file.txt'])).toBe('base');expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('base\n');expect(readFileSync(join(repo,'keep.txt'),'utf8')).toBe('keep unselected\n');expect(existsSync(join(repo,'new.txt'))).toBe(false);const recovery=await page.getByRole('button',{name:'Copy recovery location',exact:true}).getAttribute('title');expect(recovery).toBeTruthy();expect(existsSync(join(recovery!,'manifest.json'))).toBe(true);expect(readFileSync(join(recovery!,'work-0'),'utf8')).toBe('working\n');
  await page.reload();await page.locator('.working-row').click();await page.locator('.recorded-activity > summary').click();const activity=page.getByRole('region',{name:'Recorded GitNova operations',exact:true});await expect(activity.getByText('Discard',{exact:true})).toBeVisible();await activity.getByText('Recorded details',{exact:true}).click();await expect(activity.getByText(recovery!,{exact:true})).toBeVisible();await expect(activity.getByRole('button',{name:'Copy recorded location',exact:true})).toBeEnabled();await page.screenshot({path:testInfo.outputPath('persisted-discard-recovery.png')});
  await page.keyboard.press('Control+,');await page.getByLabel('Language',{exact:true}).selectOption('th');await page.keyboard.press('Escape');const thaiActivity=page.getByRole('region',{name:'การทำงานที่ GitNova บันทึกไว้',exact:true});await expect(thaiActivity).toContainText(recovery!);await page.screenshot({path:testInfo.outputPath('persisted-discard-recovery-thai.png')});
});

test('file context discard keeps staged content and rejects a stale preview', async ({ page }, testInfo) => {
  test.setTimeout(180000);const repo=join(folder,'discard-file-ui');mkdirSync(repo);git(repo,['init','-b','main']);git(repo,['config','core.hooksPath','/dev/null']);writeFileSync(join(repo,'file.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','File discard base']);writeFileSync(join(repo,'file.txt'),'staged\n');git(repo,['add','.']);writeFileSync(join(repo,'file.txt'),'working\n');
  await connectRealCore(page,join(folder,'discard-file-ui.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.locator('.working-row').click();await page.getByRole('region',{name:'Unstaged files',exact:true}).locator('.changed-file').click({button:'right'});await page.getByRole('menuitem',{name:'Discard file…',exact:true}).click();const review=page.getByRole('region',{name:'Review discard',exact:true});await expect(review.getByLabel('What to discard')).toHaveValue('unstaged');await expect(review.getByRole('button',{name:'Discard 1 file',exact:true})).toBeEnabled();writeFileSync(join(repo,'file.txt'),'late edit\n');await review.getByRole('button',{name:'Discard 1 file',exact:true}).click();await expect(review.getByRole('alert')).toContainText('Discard selection changed.');expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('late edit\n');
  await review.getByRole('button',{name:'Cancel',exact:true}).click();await page.getByRole('region',{name:'Unstaged files',exact:true}).locator('.changed-file').click({button:'right'});await page.getByRole('menuitem',{name:'Discard file…',exact:true}).click();await expect(review.getByRole('button',{name:'Discard 1 file',exact:true})).toBeEnabled();await page.screenshot({path:testInfo.outputPath('discard-unstaged-file.png')});await review.getByRole('button',{name:'Discard 1 file',exact:true}).click();await expect(review).toHaveCount(0,{timeout:45000});expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('staged\n');expect(git(repo,['show',':file.txt'])).toBe('staged');
});

test('Thai discard uses the same reviewed scope and preserves original names', async ({ page }, testInfo) => {
  test.setTimeout(180000);const repo=join(folder,'discard-thai-ui');mkdirSync(repo);git(repo,['init','-b','main']);git(repo,['config','core.hooksPath','/dev/null']);writeFileSync(join(repo,'file.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Thai discard base']);writeFileSync(join(repo,'งาน.txt'),'งานที่ยังไม่บันทึก\n');
  await connectRealCore(page,join(folder,'discard-thai-ui.json'));await page.addInitScript(()=>localStorage.setItem('gitnova.locale','th'));await page.goto('/');await page.getByLabel('เพิ่ม repository ที่มีอยู่').fill(repo);await page.getByRole('button',{name:'เปิด',exact:true}).click();await page.locator('.working-row').click();await page.getByRole('button',{name:'ทิ้งการเปลี่ยนแปลง…',exact:true}).click();const review=page.getByRole('region',{name:'ตรวจสอบการทิ้งการเปลี่ยนแปลง',exact:true});await expect(review.getByRole('button',{name:'ทิ้งการเปลี่ยนแปลง 1 ไฟล์',exact:true})).toBeEnabled();await expect(review).toContainText('งาน.txt');await page.screenshot({path:testInfo.outputPath('discard-thai-review.png')});await review.getByRole('button',{name:'ทิ้งการเปลี่ยนแปลง 1 ไฟล์',exact:true}).click();await expect(review).toHaveCount(0,{timeout:45000});expect(existsSync(join(repo,'งาน.txt'))).toBe(false);expect(git(repo,['status','--porcelain'])).toBe('');
});

test('Working changes shows a submodule pointer diff and directly restores its recorded commit', async ({ page }, testInfo) => {
  test.setTimeout(180000);const repo=join(folder,'discard-submodule-parent');const child=join(folder,'discard-submodule-source');for(const path of [repo,child]){mkdirSync(path);git(path,['init','-b','main']);git(path,['config','core.hooksPath','/dev/null']);writeFileSync(join(path,'file.txt'),'base\n');git(path,['add','.']);git(path,['commit','-m','Submodule working base']);}
  git(repo,['-c','protocol.file.allow=always','submodule','add',child,'_dags']);git(repo,['commit','-am','Record _dags']);const checkout=join(repo,'_dags');const recorded=git(checkout,['rev-parse','HEAD']);writeFileSync(join(checkout,'file.txt'),'child next\n');git(checkout,['commit','-am','Child next']);const next=git(checkout,['rev-parse','HEAD']);const parent=git(repo,['rev-parse','HEAD']);const index=readFileSync(join(repo,'.git/index'));
  await connectRealCore(page,join(folder,'discard-submodule-ui.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.locator('.working-row').click();await expect(page.getByRole('region',{name:'Before code',exact:true})).toContainText(recorded);await expect(page.getByRole('region',{name:'After code',exact:true})).toContainText(next);await expect(page.getByRole('alert')).toHaveCount(0);const related=page.locator('.working-submodule');await related.getByRole('button',{name:'Restore recorded…',exact:true}).click();await expect(related.getByRole('button',{name:'Restore recorded version',exact:true})).toBeEnabled();await page.screenshot({path:testInfo.outputPath('working-submodule-recorded-restore.png')});await related.getByRole('button',{name:'Restore recorded version',exact:true}).click();await expect(page.getByText('Working tree clean',{exact:true})).toBeVisible({timeout:45000});expect(git(checkout,['rev-parse','HEAD'])).toBe(recorded);expect(git(checkout,['rev-parse','main'])).toBe(next);expect(git(repo,['rev-parse','HEAD'])).toBe(parent);expect(readFileSync(join(repo,'.git/index'))).toEqual(index);
});


test('pending merge unstages one or all files, reviews working diffs and finishes only restaged content', async ({page},testInfo)=>{
  test.setTimeout(240000);const repo=join(folder,'merge-unstage-ui');mkdirSync(repo);git(repo,['init','-b','main']);git(repo,['config','core.hooksPath','/dev/null']);writeFileSync(join(repo,'file.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Unstage base']);git(repo,['switch','-c','incoming']);writeFileSync(join(repo,'file.txt'),'incoming version\n');writeFileSync(join(repo,'new.txt'),'new incoming content\n');git(repo,['add','.']);git(repo,['commit','-m','Incoming unstage work']);const incoming=git(repo,['rev-parse','HEAD']);git(repo,['switch','main']);writeFileSync(join(repo,'destination.txt'),'destination\n');git(repo,['add','.']);git(repo,['commit','-m','Destination work']);const head=git(repo,['rev-parse','HEAD']);
  await connectRealCore(page,join(folder,'merge-unstage-ui.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.getByRole('button',{name:/Incoming unstage work/}).click({button:'right'});await page.getByRole('menuitem',{name:'Merge into main…',exact:true}).click();await page.getByRole('button',{name:'Start merge',exact:true}).click();
  const inspector=page.locator('.merge-detail');const staged=inspector.getByRole('region',{name:'Staged files',exact:true});const unstaged=inspector.getByRole('region',{name:'Unstaged files',exact:true});await expect(staged.locator('.changed-file')).toHaveCount(2,{timeout:45000});
  await inspector.getByRole('button',{name:'Unstage file.txt',exact:true}).click();await expect(inspector.getByRole('button',{name:'Unstage file',exact:true})).toBeEnabled();expect(git(repo,['diff','--cached','--name-only'])).toContain('file.txt');await inspector.getByRole('button',{name:'Unstage file',exact:true}).click();await expect(unstaged.locator('.changed-file')).toHaveCount(1,{timeout:45000});await expect(staged.locator('.changed-file')).toHaveCount(1);expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('incoming version\n');
  await unstaged.locator('.changed-file').filter({hasText:'file.txt'}).click();await expect(page.getByRole('region',{name:'After code',exact:true})).toContainText('incoming version');await inspector.getByRole('button',{name:'Review & stage working result',exact:true}).click();await inspector.getByRole('button',{name:'Apply resolution',exact:true}).click();await expect(staged.locator('.changed-file')).toHaveCount(2,{timeout:45000});
  await inspector.getByRole('button',{name:'Unstage all changes',exact:true}).click();await expect(inspector.getByRole('button',{name:'Unstage 2 files',exact:true})).toBeEnabled();await expect(page.getByRole('region',{name:'After code',exact:true})).toContainText('incoming version');await page.screenshot({path:testInfo.outputPath('merge-unstage-all-review.png')});await inspector.getByRole('button',{name:'Unstage 2 files',exact:true}).click();await expect(staged.locator('.changed-file')).toHaveCount(0,{timeout:45000});await expect(unstaged.locator('.changed-file')).toHaveCount(2);expect(git(repo,['rev-parse','HEAD'])).toBe(head);expect(readFileSync(join(repo,'.git/MERGE_HEAD'),'utf8').trim()).toBe(incoming);expect(readFileSync(join(repo,'new.txt'),'utf8')).toBe('new incoming content\n');
  await unstaged.locator('.changed-file').filter({hasText:'new.txt'}).click();await expect(page.getByRole('region',{name:'After code',exact:true})).toContainText('new incoming content');await page.keyboard.press('Control+,');await page.getByLabel('Language',{exact:true}).selectOption('th');await page.keyboard.press('Escape');await expect(inspector.getByRole('button',{name:'นำการเปลี่ยนแปลงทั้งหมดออกจาก staged',exact:true})).toBeDisabled();await page.screenshot({path:testInfo.outputPath('merge-unstaged-thai.png')});await page.keyboard.press('Control+,');await page.getByLabel('ภาษา',{exact:true}).selectOption('en');await page.keyboard.press('Escape');
  await unstaged.locator('.changed-file').filter({hasText:'file.txt'}).click();await inspector.getByRole('button',{name:'Review & stage working result',exact:true}).click();await inspector.getByRole('button',{name:'Apply resolution',exact:true}).click();await expect(staged.locator('.changed-file')).toHaveCount(1,{timeout:45000});await inspector.getByLabel('Merge message',{exact:true}).fill('Merge only reviewed tracked file');await inspector.getByRole('button',{name:'Review merge commit',exact:true}).click();await inspector.getByRole('button',{name:'Finish merge',exact:true}).click();await expect(page.getByRole('heading',{name:'Merge only reviewed tracked file',exact:true})).toBeVisible({timeout:45000});expect(git(repo,['show','-s','--format=%P','HEAD'])).toBe(`${head} ${incoming}`);expect(git(repo,['ls-tree','--name-only','HEAD'])).not.toContain('new.txt');expect(readFileSync(join(repo,'new.txt'),'utf8')).toBe('new incoming content\n');
});


test('long merge paths keep unstage controls visible and clickable in English and Thai',async({page},testInfo)=>{
  test.setTimeout(120000);const repo=join(folder,'merge-long-path-controls');mkdirSync(repo);git(repo,['init','-b','main']);git(repo,['config','core.hooksPath','/dev/null']);writeFileSync(join(repo,'base.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Long paths base']);git(repo,['switch','-c','incoming']);const directory='artifacts/customer-guide/generated-video-output';mkdirSync(join(repo,directory),{recursive:true});for(const name of ['finetune-hyperframes-rock-customer-guide-narration-neural-male.srt','finetune-hyperframes-customer-guide-full-delivery-notes-english.txt'])writeFileSync(join(repo,directory,name),'incoming content\n');git(repo,['add','.']);git(repo,['commit','-m','Incoming long path work']);git(repo,['switch','main']);writeFileSync(join(repo,'destination.txt'),'destination\n');git(repo,['add','.']);git(repo,['commit','-m','Destination']);
  await connectRealCore(page,join(folder,'merge-long-path-controls.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.getByRole('button',{name:/Incoming long path work/}).click({button:'right'});await page.getByRole('menuitem',{name:'Merge into main…',exact:true}).click();await page.getByRole('button',{name:'Start merge',exact:true}).click();const inspector=page.locator('.merge-detail');await expect(inspector.locator('.file-stage-action')).toHaveCount(2,{timeout:45000});
  for(const locale of ['en','th']){
    if(locale==='th'){await page.keyboard.press('Control+,');await page.getByLabel('Language',{exact:true}).selectOption('th');await page.keyboard.press('Escape');}
    for(const width of [1360,1000]){
      await page.setViewportSize({width,height:900});const all=inspector.getByRole('button',{name:locale==='en'?'Unstage all changes':'นำการเปลี่ยนแปลงทั้งหมดออกจาก staged',exact:true});await expect(all).toBeEnabled();
      for(const button of [all,inspector.locator('.file-stage-action').first(),inspector.locator('.file-stage-action').last()]){
        const pane=await inspector.boundingBox();const box=await button.boundingBox();expect(box).not.toBeNull();expect(box!.x).toBeGreaterThanOrEqual(pane!.x);expect(box!.x+box!.width).toBeLessThanOrEqual(pane!.x+pane!.width);
        expect(await button.evaluate(node=>{const r=node.getBoundingClientRect();return document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.closest('button')===node;})).toBe(true);
      }
      expect(await inspector.evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
      await page.screenshot({path:testInfo.outputPath(`merge-long-path-controls-${locale}-${width}.png`)});
    }
  }
});

test('pending merge discard all reviews and cancels, then removes unstaged files while keeping the merge',async({page},testInfo)=>{
  test.setTimeout(240000);
  const repo=join(folder,'merge-discard-ui');mkdirSync(repo);git(repo,['init','-b','main']);git(repo,['config','core.hooksPath','/dev/null']);
  writeFileSync(join(repo,'base.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Discard merge base']);git(repo,['switch','-c','incoming']);
  const directory='artifacts/customer-guide/long-generated-output';mkdirSync(join(repo,directory),{recursive:true});
  const files=['finetune-customer-guide-video-narration-delivery-notes.txt','finetune-customer-guide-neural-narration-subtitles-th.srt'];
  for(const name of files)writeFileSync(join(repo,directory,name),'incoming saved content\n');git(repo,['add','.']);git(repo,['commit','-m','Incoming discard work']);
  const incoming=git(repo,['rev-parse','HEAD']);writeFileSync(join(repo,'saved-note.txt'),'Saved across branches\n');git(repo,['stash','push','--include-untracked','-m','Saved before merge']);const saved=git(repo,['rev-parse','refs/stash']);git(repo,['switch','main']);writeFileSync(join(repo,'destination.txt'),'destination\n');git(repo,['add','.']);git(repo,['commit','-m','Destination']);const head=git(repo,['rev-parse','HEAD']);
  // Hold delivery after a real Rust progress event while inspecting the busy UI.
  // Fast runners can otherwise finish between separate Playwright assertions.
  let releaseProgress!:()=>void;
  const progressInspected=new Promise<void>(resolve=>{releaseProgress=resolve;});
  await connectRealCore(page,join(folder,'merge-discard-ui.json'),undefined,0,async(command,event)=>{
    if(command==='discard_operation_changes' && event.phase==='discarding' && event.total===2)await progressInspected;
  });await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();
  await page.getByRole('button',{name:/Incoming discard work/}).click({button:'right'});await page.getByRole('menuitem',{name:'Merge into main…',exact:true}).click();await page.getByRole('button',{name:'Start merge',exact:true}).click();
  const inspector=page.locator('.merge-detail');await expect(inspector.getByRole('button',{name:'Unstage all changes',exact:true})).toBeEnabled({timeout:45000});await inspector.getByRole('button',{name:'Unstage all changes',exact:true}).click();await inspector.getByRole('button',{name:'Unstage 2 files',exact:true}).click();
  await expect(inspector.getByRole('region',{name:'Unstaged files',exact:true}).locator('.changed-file')).toHaveCount(2,{timeout:45000});
  const trash=inspector.getByRole('button',{name:'Discard all changes…',exact:true});await expect(trash).toBeEnabled();await trash.click();const review=inspector.locator('.discard-review');await expect(review.getByRole('button',{name:'Discard 2 files',exact:true})).toBeEnabled();await expect(review).toContainText('Discard keeps this operation pending.');
  await review.getByRole('button',{name:'Cancel',exact:true}).click();for(const name of files)expect(existsSync(join(repo,directory,name))).toBe(true);
  await trash.click();await expect(review.getByRole('button',{name:'Discard 2 files',exact:true})).toBeEnabled();await page.screenshot({path:testInfo.outputPath('merge-discard-review.png')});
  await page.keyboard.press('Control+,');await page.getByLabel('Language',{exact:true}).selectOption('th');await page.keyboard.press('Escape');await expect(review).toContainText('Discard จะคงการดำเนินการนี้ไว้');await page.screenshot({path:testInfo.outputPath('merge-discard-review-thai.png')});
  try {
    await review.getByRole('button',{name:'ทิ้งการเปลี่ยนแปลง 2 ไฟล์',exact:true}).click();
    await expect(review.getByRole('progressbar')).toBeVisible();
    await expect(review.getByRole('progressbar')).toHaveAttribute('max','2');
    await expect(review.locator('.discard-progress small')).toContainText('%');
    const progressBox=await review.getByRole('progressbar').boundingBox();const paneBox=await inspector.boundingBox();
    expect(progressBox!.y+progressBox!.height).toBeLessThanOrEqual(paneBox!.y+paneBox!.height);
    await page.screenshot({path:testInfo.outputPath('merge-discard-progress.png')});
  } finally { releaseProgress(); }
  await expect(review).toHaveCount(0,{timeout:45000});await expect(inspector).toBeVisible();
  for(const name of files)expect(existsSync(join(repo,directory,name))).toBe(false);expect(git(repo,['rev-parse','HEAD'])).toBe(head);expect(readFileSync(join(repo,'.git/MERGE_HEAD'),'utf8').trim()).toBe(incoming);
  const recovery=await page.locator('.copy-recovery').getAttribute('title');expect(recovery).toBeTruthy();expect(readFileSync(join(recovery!,'work-0'),'utf8')).toBe('incoming saved content\n');
  const events=await page.evaluate(()=>(window as unknown as {gitnovaProgressEvents: {phase:string;completed:number;total:number}[]}).gitnovaProgressEvents);for(const phase of ['checking','backing-up','discarding'])expect(events.some(e=>e.phase===phase)).toBe(true);expect(events.every(e=>e.completed<=e.total)).toBe(true);
  await changeLanguageThroughSettings(page,'en');
  await expect(inspector).toContainText('No file changes remain, but Merge is still active.');
  await expect(page.locator('.working-stash-actions').getByRole('button',{name:'Pop…',exact:true})).toBeDisabled();
  await page.locator('.stash-graph-row').click();const stash=page.locator('.stash-controls');
  await expect(stash).toContainText('even with zero changed files');await expect(stash.getByRole('button',{name:'Pop on main',exact:true})).toBeDisabled();
  expect(git(repo,['rev-parse','refs/stash'])).toBe(saved);expect(existsSync(join(repo,'saved-note.txt'))).toBe(false);
  await stash.getByRole('button',{name:'Review pending Merge',exact:true}).click();
  await inspector.getByRole('button',{name:'Review abort…',exact:true}).click();await expect(inspector.getByRole('button',{name:'Abort merge & save edits',exact:true})).toBeEnabled();
  await inspector.getByRole('button',{name:'Back',exact:true}).click();expect(existsSync(join(repo,'.git/MERGE_HEAD'))).toBe(true);expect(git(repo,['rev-parse','refs/stash'])).toBe(saved);
  await inspector.getByRole('button',{name:'Review abort…',exact:true}).click();await inspector.getByRole('button',{name:'Abort merge & save edits',exact:true}).click();
  await expect(inspector).toHaveCount(0,{timeout:45000});expect(existsSync(join(repo,'.git/MERGE_HEAD'))).toBe(false);
  const pop=page.locator('.working-stash-actions').getByRole('button',{name:'Pop…',exact:true});await expect(pop).toBeEnabled();await pop.click();
  await expect(stash.getByRole('button',{name:'Pop on main',exact:true})).toBeEnabled();await stash.getByRole('button',{name:'Pop on main',exact:true}).click();await expect(stash).toHaveCount(0,{timeout:45000});
  expect(readFileSync(join(repo,'saved-note.txt'),'utf8')).toBe('Saved across branches\n');expect(git(repo,['stash','list'])).toBe('');expect(git(repo,['rev-parse','HEAD'])).toBe(head);expect(git(repo,['rev-parse','incoming'])).toBe(incoming);

});

test('open Pop review follows an external branch change without replaying a write', async ({ page }) => {
  test.setTimeout(120000);
  const repo=join(folder,'pop-live-context');mkdirSync(repo);git(repo,['init','-b','main']);
  writeFileSync(join(repo,'file.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Pop context base']);
  git(repo,['switch','-c','develop']);writeFileSync(join(repo,'develop.txt'),'develop only\n');git(repo,['add','.']);git(repo,['commit','-m','Develop tip']);const develop=git(repo,['rev-parse','HEAD']);
  git(repo,['switch','main']);const main=git(repo,['rev-parse','HEAD']);writeFileSync(join(repo,'file.txt'),'saved on main\n');git(repo,['stash','push','-m','Live Pop review']);const saved=git(repo,['rev-parse','refs/stash']);
  await connectRealCore(page,join(folder,'pop-live-context.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();
  await page.locator('.working-stash-actions').getByRole('button',{name:'Pop…',exact:true}).click();const panel=page.locator('.stash-controls');await expect(panel.getByRole('button',{name:'Pop on main',exact:true})).toBeEnabled();
  await panel.getByText('Options and recovery',{exact:true}).click();await panel.getByRole('button',{name:'Saved index',exact:true}).click();
  git(repo,['switch','develop']);
  await expect(panel.getByRole('button',{name:'Pop on develop',exact:true})).toBeEnabled({timeout:30000});await expect(panel.getByRole('button',{name:'Saved index',exact:true})).toHaveAttribute('aria-pressed','true');
  expect(git(repo,['rev-parse','refs/stash'])).toBe(saved);expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('base\n');
  await panel.getByRole('button',{name:'Pop on develop',exact:true}).click();await expect(panel).toHaveCount(0,{timeout:45000});
  expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('saved on main\n');expect(git(repo,['stash','list'])).toBe('');expect(git(repo,['rev-parse','HEAD'])).toBe(develop);expect(git(repo,['rev-parse','main'])).toBe(main);
});

test('merge method distinguishes a real two-parent merge from explicit fast-forward on linear history', async ({page},testInfo) => {
  test.setTimeout(180000);
  const repo=join(folder,'merge-method-linear');mkdirSync(repo);git(repo,['init','-b','main']);git(repo,['config','user.name','Merge Method Test']);git(repo,['config','user.email','method@example.invalid']);git(repo,['config','commit.gpgsign','false']);git(repo,['config','core.hooksPath','/dev/null']);
  writeFileSync(join(repo,'file.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Method base']);const original=git(repo,['rev-parse','HEAD']);
  git(repo,['switch','-c','feature/linear']);writeFileSync(join(repo,'file.txt'),'one\n');git(repo,['commit','-am','Feature one']);writeFileSync(join(repo,'file.txt'),'base\n');git(repo,['commit','-am','Feature two']);const source=git(repo,['rev-parse','HEAD']);git(repo,['switch','main']);
  await connectRealCore(page,join(folder,'merge-method-linear.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();
  await page.locator(`button#commit-${source}`).click({button:'right'});await page.getByRole('menuitem',{name:'Merge into main…',exact:true}).click();
  const method=page.getByLabel('Merge method',{exact:true});await expect(method).toHaveValue('mergeCommit');await expect(page.getByRole('button',{name:'Start merge',exact:true})).toBeEnabled();
  await method.selectOption('fastForwardOnly');await expect(page.getByRole('button',{name:'Fast-forward branch',exact:true})).toBeEnabled();expect(git(repo,['rev-parse','HEAD'])).toBe(original);
  await method.selectOption('mergeCommit');await expect(page.getByRole('button',{name:'Start merge',exact:true})).toBeEnabled();await page.getByRole('button',{name:'Start merge',exact:true}).click();
  const inspector=page.getByLabel('Merge working changes',{exact:true});await expect(inspector).toBeVisible({timeout:45000});expect(git(repo,['rev-parse','HEAD'])).toBe(original);await expect(inspector).toContainText('Finishing still records both parents');await expect(inspector.getByRole('button',{name:'Review merge commit',exact:true})).toHaveClass(/primary/);
  await inspector.getByRole('button',{name:'Review merge commit',exact:true}).click();await inspector.getByRole('button',{name:'Finish merge',exact:true}).click();
  await expect(inspector).toHaveCount(0,{timeout:45000});const merged=git(repo,['rev-parse','HEAD']);expect(merged).not.toBe(source);expect(git(repo,['show','-s','--format=%P','HEAD'])).toBe(`${original} ${source}`);expect(git(repo,['rev-parse','feature/linear'])).toBe(source);
  const node=page.locator(`button#commit-${merged}`);await expect(node.locator('.merge-node')).toBeVisible();await expect(node.locator('.graph-mark path:not(.ref-connector)')).toHaveCount(2);
  await expect(page.locator(`button#commit-${source}`)).toBeVisible();await page.screenshot({path:testInfo.outputPath('linear-history-explicit-merge-junction.png')});
});

test('visible Push and graph counters publish three reviewed commits then synchronize', async ({page},testInfo) => {
  test.setTimeout(180000);
  const repo=join(folder,'visible-push'),bare=join(folder,'visible-push.git');mkdirSync(repo);git(repo,['init','-b','main']);git(folder,['init','--bare',bare]);
  writeFileSync(join(repo,'file.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Push base']);const base=git(repo,['rev-parse','HEAD']);git(repo,['remote','add','origin',bare]);git(repo,['push','-u','origin','main']);
  git(repo,['switch','-c','feature']);writeFileSync(join(repo,'file.txt'),'one\n');git(repo,['commit','-am','Feature one']);writeFileSync(join(repo,'file.txt'),'two\n');git(repo,['commit','-am','Feature two']);git(repo,['switch','main']);git(repo,['merge','--no-ff','-m','Merge feature','feature']);const tip=git(repo,['rev-parse','HEAD']);
  await connectRealCore(page,join(folder,'visible-push.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();
  await expect(page.locator('.push-current .sync-count')).toHaveText('3');await expect(page.locator('.sync-pull .sync-count')).toHaveText('0');await expect(page.locator('.push-current svg')).toBeVisible();await expect(page.locator('.sync-pull svg')).toBeVisible();
  const current=page.locator('.branch-current .branch-tracking');await expect(current).toContainText('3↑');const badge=page.locator('[data-ref-name="refs/heads/main"] .branch-tracking');await expect(badge).toContainText('3↑');
  await page.getByRole('button',{name:'Switch branch',exact:true}).click();await expect(page.getByRole('button',{name:'Select branch main',exact:true})).toContainText('3↑');await page.keyboard.press('Escape');
  await expect(page.locator('.push-current')).toBeVisible();await page.locator('.push-current').click();const panel=page.locator('.ref-manager');await expect(page.getByLabel('Remote',{exact:true})).toHaveValue('origin');await expect(page.getByLabel('Destination branch',{exact:true})).toHaveValue('main');
  await panel.getByRole('button',{name:'Check destination & review',exact:true}).click();await expect(panel).toContainText('3 outgoing commits');expect(git(bare,['rev-parse','main'])).toBe(base);await page.screenshot({path:testInfo.outputPath('visible-push-three-ahead-preview.png')});
  await panel.getByRole('button',{name:'Push reviewed branch',exact:true}).click();await expect(panel).toHaveCount(0,{timeout:45000});await expect(current).toContainText('=');await expect(badge).toContainText('=');await expect(page.locator('.push-current .sync-count')).toHaveText('0');await expect(page.locator('.sync-pull .sync-count')).toHaveText('0');expect(git(bare,['rev-parse','main'])).toBe(tip);expect(git(repo,['rev-parse','HEAD'])).toBe(tip);expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('two\n');
  const longBranch='topic/'+ 'long-branch-name-'.repeat(6);git(repo,['branch','-m',longBranch]);await page.setViewportSize({width:780,height:700});await expect(page.locator('.branch-current')).toContainText(longBranch);await expect(current).toHaveText('=');
  expect(await current.evaluate(node=>{const box=node.getBoundingClientRect(),parent=node.closest('button')!.getBoundingClientRect();return box.width>0&&box.x>=parent.x&&box.right<=parent.right;})).toBe(true);
  await page.screenshot({path:testInfo.outputPath('long-branch-sync-count-visible.png')});
  git(repo,['branch','--unset-upstream']);await expect(page.locator('.sync-pull .sync-count')).toHaveAttribute('title',/Display comparison only/);await expect(current).toHaveText('=');await expect(page.locator('.sync-pull .sync-count')).toHaveText('0');
  git(repo,['branch','--set-upstream-to=origin/main']);await expect(current).toHaveText('=');await expect(page.locator('.sync-pull .sync-count')).toHaveText('0');
});

test('configured upstream counters show both directions and direct graph Push keeps the actual destination',async({page},testInfo)=>{
  test.setTimeout(180000);await page.setViewportSize({width:1000,height:850});
  const repo=join(folder,'tracking-target'),bare=join(folder,'tracking-target.git'),other=join(folder,'tracking-writer');mkdirSync(repo);git(repo,['init','-b','main']);git(folder,['init','--bare',bare]);
  writeFileSync(join(repo,'file.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Tracking base']);git(repo,['remote','add','origin',bare]);git(repo,['push','-u','origin','main:release']);git(repo,['config','push.default','upstream']);git(repo,['remote','add','backup',bare]);
  git(folder,['clone','--branch','release',bare,other]);git(repo,['commit','--allow-empty','-m','Local ahead']);const local=git(repo,['rev-parse','HEAD']);for(const message of ['Remote one','Remote two'])git(other,['commit','--allow-empty','-m',message]);git(other,['push','origin','release']);const remote=git(other,['rev-parse','HEAD']);git(repo,['fetch','origin']);
  await connectRealCore(page,join(folder,'tracking-target.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();
  await expect(page.locator('.push-current .sync-count')).toHaveText('1');await expect(page.locator('.sync-pull .sync-count')).toHaveText('2');
  const counter=page.locator('.branch-current .branch-tracking');await expect(counter).toContainText('1↑');await expect(counter).toContainText('2↓');await expect(counter).toHaveAttribute('title',/origin\/release/);
  expect(await page.locator('.topbar').evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
  await page.locator(`button#commit-${local}`).click({button:'right'});await page.getByRole('menuitem',{name:'Push main…',exact:true}).click();await expect(page.getByLabel('Remote',{exact:true})).toHaveValue('origin');await expect(page.getByLabel('Destination branch',{exact:true})).toHaveValue('release');
  await page.getByRole('button',{name:'Check destination & review',exact:true}).click();const panel=page.locator('.ref-manager');await expect(panel.locator('.push-review')).toContainText('main → origin/release');await expect(panel.getByRole('button',{name:'Push reviewed branch',exact:true})).toBeDisabled();await expect(panel.locator('.push-review')).not.toContainText('0 outgoing commits');expect(git(bare,['rev-parse','release'])).toBe(remote);expect(git(repo,['rev-parse','HEAD'])).toBe(local);await page.screenshot({path:testInfo.outputPath('ahead-behind-diverged-push-review.png')});
});

test('remote picker Fetch refreshes counters and Pull reviews current branch with differently named upstream', async ({page},testInfo) => {
  test.setTimeout(180000);await page.setViewportSize({width:1000,height:850});
  const repo=join(folder,'direct-sync'),bare=join(folder,'direct-sync.git'),writer=join(folder,'direct-sync-writer');mkdirSync(repo);git(repo,['init','-b','main']);git(folder,['init','--bare',bare]);
  writeFileSync(join(repo,'file.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Sync base']);const base=git(repo,['rev-parse','HEAD']);git(repo,['remote','add','origin',bare]);git(repo,['push','-u','origin','main:release']);git(repo,['branch','release']);git(folder,['clone','--branch','release',bare,writer]);
  await connectRealCore(page,join(folder,'direct-sync.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await expect(page.locator('.branch-current .branch-tracking')).toHaveText('=');
  await expect(page.locator('.topbar .branch-current,.topbar .sync-pull,.topbar .push-current')).toHaveCount(0);await expect(page.locator('.contextbar .branch-current')).toBeVisible();await expect(page.locator('.contextbar .sync-pull')).toBeVisible();await expect(page.locator('.contextbar .push-current')).toBeVisible();
  for(const width of [1360,1101,1100,1000,850,780]){
    await page.setViewportSize({width,height:width===780?560:900});
    for(const selector of ['.topbar','.contextbar'])expect(await page.locator(selector).evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
    const mark=page.locator('.topbar .brand-mark');
    const size=width<=1100?'31px':'36px';
    await expect(mark.locator('img')).toBeVisible();
    await expect(mark).toHaveCSS('width',size);
    await expect(mark).toHaveCSS('height',size);
    await expect(page.locator('.app-footer')).toContainText('GitNova · by edocstudio');
    await expect(page.locator('.context-subtitle')).toHaveText('direct-sync');
    await page.locator('.branch-current').click();const box=(await page.locator('.branch-menu').boundingBox())!;expect(box.x).toBeGreaterThanOrEqual(0);expect(box.x+box.width).toBeLessThanOrEqual(width);expect(box.y+box.height).toBeLessThanOrEqual(width===780?560:900);await page.keyboard.press('Escape');
    await page.screenshot({path:testInfo.outputPath(`repository-toolbar-${width}.png`)});
  }
  await page.setViewportSize({width:1000,height:850});
  writeFileSync(join(writer,'file.txt'),'remote change\n');git(writer,['commit','-am','Incoming remote change']);git(writer,['push','origin','release']);const target=git(writer,['rev-parse','HEAD']);
  await expect(page.locator('.sync-fetch')).toHaveCount(0);await page.locator('.branch-current').click();await page.getByRole('button',{name:/^Remotes/}).click();await page.getByRole('button',{name:'Fetch branches from origin',exact:true}).click();await expect(page.getByRole('status').filter({hasText:'Remote branches refreshed.'})).toBeVisible({timeout:45000});await page.keyboard.press('Escape');await expect(page.locator('.branch-current .branch-tracking')).toHaveText('1↓');await expect(page.locator('.sync-pull .sync-count')).toHaveText('1');expect(git(repo,['rev-parse','HEAD'])).toBe(base);expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('base\n');
  expect(await page.locator('.topbar').evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
  await page.locator('.sync-pull').click();const panel=page.locator('.sync-review');await expect(panel.locator('.pull-preview')).toContainText('origin/release → main',{timeout:45000});await expect(panel.locator('.pull-preview')).toContainText('1 to pull');expect(git(repo,['rev-parse','HEAD'])).toBe(base);await page.screenshot({path:testInfo.outputPath('fetch-pull-current-review.png')});await panel.getByRole('button',{name:'Close',exact:true}).click();expect(git(repo,['rev-parse','HEAD'])).toBe(base);
  await page.locator(`button#commit-${base}`).click({button:'right'});await page.getByRole('menuitem',{name:'Pull into main…',exact:true}).click();await expect(panel.locator('.pull-preview')).toContainText('origin/release → main',{timeout:45000});await panel.getByRole('button',{name:'Pull into main',exact:true}).click();await expect(panel).toHaveCount(0,{timeout:45000});await expect(page.locator('.branch-current .branch-tracking')).toHaveText('=');await expect(page.locator('.sync-pull .sync-count')).toHaveText('0');expect(git(repo,['branch','--show-current'])).toBe('main');expect(git(repo,['rev-parse','HEAD'])).toBe(target);expect(git(repo,['rev-parse','release'])).toBe(base);expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('remote change\n');
});

test('remote picker Fetch selects among multiple remotes and Pull explains missing upstream without changing dirty work', async ({page}) => {
  test.setTimeout(120000);const repo=join(folder,'sync-choice'),one=join(folder,'sync-one.git'),two=join(folder,'sync-two.git');mkdirSync(repo);git(repo,['init','-b','main']);git(folder,['init','--bare',one]);git(folder,['init','--bare',two]);writeFileSync(join(repo,'file.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Choice base']);const base=git(repo,['rev-parse','HEAD']);git(repo,['remote','add','one',one]);git(repo,['remote','add','two',two]);git(repo,['push','one','main']);writeFileSync(join(repo,'file.txt'),'dirty\n');
  await connectRealCore(page,join(folder,'sync-choice.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.locator('.branch-current').click();await page.getByRole('button',{name:/^Remotes/}).click();await expect(page.getByRole('button',{name:'Fetch branches from two',exact:true})).toBeVisible();await page.getByRole('button',{name:'Fetch branches from one',exact:true}).click();await expect(page.getByRole('status').filter({hasText:'Remote branches refreshed.'})).toBeVisible({timeout:45000});await page.keyboard.press('Escape');const panel=page.locator('.sync-review');expect(git(repo,['rev-parse','HEAD'])).toBe(base);expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('dirty\n');await page.locator('.sync-pull').click();await expect(panel.getByRole('alert')).toContainText('Configure a remote upstream');expect(git(repo,['rev-parse','HEAD'])).toBe(base);expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('dirty\n');
});

test('clone reviews the absent destination then opens real history with native loading phases',async({page},testInfo)=>{
  test.setTimeout(120000);const source=join(folder,'clone-source'),destination=join(folder,'cloned-project');mkdirSync(source);git(source,['init','-b','main']);writeFileSync(join(source,'file.txt'),'real clone\n');git(source,['add','.']);git(source,['commit','-m','Clone browser fixture']);const expected=git(source,['rev-parse','HEAD']);
  await connectRealCore(page,join(folder,'clone-ui.json'));await page.goto('/');await page.locator('.clone-controls > summary').click();const controls=page.locator('.clone-controls');await controls.getByLabel('Repository URL or local source',{exact:true}).fill(source);await controls.getByLabel('New clone folder',{exact:true}).fill(destination);await controls.getByRole('button',{name:'Review clone',exact:true}).click();await expect(controls.locator('.clone-preview')).toContainText('cloned-project');expect(existsSync(destination)).toBe(false);await controls.getByRole('button',{name:'Clone & open graph',exact:true}).scrollIntoViewIfNeeded();await page.screenshot({path:testInfo.outputPath('clone-workspace-review.png')});await controls.getByRole('button',{name:'Clone & open graph',exact:true}).click();await expect(page.locator(`button#commit-${expected}`)).toBeVisible({timeout:45000});await expect(page.locator('.repo-picker')).toContainText('cloned-project');expect(readFileSync(join(destination,'file.txt'),'utf8')).toBe('real clone\n');expect(git(destination,['rev-parse','--symbolic-full-name','@{upstream}'])).toBe('refs/remotes/origin/main');
  const phases=await page.evaluate(()=>(window as unknown as {gitnovaProgressEvents?:{phase:string}[]}).gitnovaProgressEvents?.map(event=>event.phase)??[]);expect(phases).toContain('cloning');expect(phases).toContain('verifying-clone');
});

test('workspace clone retains drafts and refuses a destination created after preview',async({page})=>{
  test.setTimeout(120000);const source=join(folder,'clone-existing-source'),destination=join(folder,'clone-raced-destination');mkdirSync(source);git(source,['init','-b','main']);git(source,['commit','--allow-empty','-m','Existing source']);
  await connectRealCore(page,join(folder,'clone-race.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(source);await page.getByRole('button',{name:'Open',exact:true}).click();await page.locator('.repo-picker').click();await page.locator('.clone-controls > summary').click();const controls=page.locator('.clone-controls');await controls.getByLabel('Repository URL or local source',{exact:true}).fill(source);await controls.getByLabel('New clone folder',{exact:true}).fill(destination);await page.keyboard.press('Escape');await expect(controls).toHaveCount(0);await page.locator('.repo-picker').click();await page.locator('.clone-controls > summary').click();await expect(controls.getByLabel('New clone folder',{exact:true})).toHaveValue(destination);await controls.getByRole('button',{name:'Review clone',exact:true}).click();await expect(controls.locator('.clone-preview')).toBeVisible();mkdirSync(destination);writeFileSync(join(destination,'keep.txt'),'untouched');await controls.getByRole('button',{name:'Clone & open graph',exact:true}).click();await expect(controls.getByRole('alert')).toContainText('already exists');expect(readFileSync(join(destination,'keep.txt'),'utf8')).toBe('untouched');expect(existsSync(join(destination,'.git'))).toBe(false);expect(git(source,['log','-1','--format=%s'])).toBe('Existing source');
});

test('failed clone remains visible after restart without creating a repository membership',async({page})=>{
  test.setTimeout(120000);const source=join(folder,'not-a-git-source'),destination=join(folder,'failed-clone');mkdirSync(source);writeFileSync(join(source,'keep.txt'),'source untouched');await connectRealCore(page,join(folder,'clone-recovery.json'));await page.goto('/');await page.locator('.clone-controls > summary').click();const controls=page.locator('.clone-controls');await controls.getByLabel('Repository URL or local source',{exact:true}).fill(source);await controls.getByLabel('New clone folder',{exact:true}).fill(destination);await controls.getByRole('button',{name:'Review clone',exact:true}).click();await controls.getByRole('button',{name:'Clone & open graph',exact:true}).click();await expect(controls.locator('.notice')).toContainText('Clone stopped',{timeout:45000});await page.reload();await page.locator('.clone-controls > summary').click();await controls.locator('.clone-attempts > summary').click();await expect(controls.locator('.clone-attempts')).toContainText('failed-clone');await expect(controls.locator('.clone-attempts')).toContainText('Clone stopped');await expect(page.locator('.repository-view')).toHaveCount(0);expect(readFileSync(join(source,'keep.txt'),'utf8')).toBe('source untouched');
});

function pickerFixture(name: string, pinned: number[], count=7) {
  const parent=join(folder,name),state=join(folder,`${name}.json`);mkdirSync(parent);const paths:string[]=[];
  const invoke=(command:string,args:unknown):Catalog=>{const result=JSON.parse(execFileSync(bridge,[state],{input:JSON.stringify({command,args}),encoding:'utf8',maxBuffer:4*1024*1024}));if(result.error)throw new Error(result.error.message);return result.ok;};
  let catalog=invoke('catalog',{});
  for(let index=0;index<count;index++){const path=join(parent,index===1?'team-a':'team-b',`project-${index}`);mkdirSync(path,{recursive:true});git(path,['init','-b','main']);git(path,['commit','--allow-empty','-m',`Picker project ${index}`]);paths.push(path);catalog=invoke('add_repository',{path});}
  for(const index of pinned){const membership=catalog.workspaces[0].memberships.find((entry:{name:string})=>entry.name===`project-${index}`);catalog=invoke('pin_repository',{membershipId:membership.id});}
  return {state,paths,catalog};
}

test('repository picker limits pages to five, filters every page by name and path, and reads visible statuses only',async({page},testInfo)=>{
  test.setTimeout(150000);const fixture=pickerFixture('picker-pages',[0]);const statusIds:string[]=[];
  await connectRealCore(page,fixture.state,(command,args)=>{if(command==='repository_status')statusIds.push((args as {membershipId:string}).membershipId);});await page.goto('/');await expect(page.locator('.repo-picker')).toContainText('project-6');await page.locator('.repo-picker').click();const list=page.locator('.repo-list');const search=list.getByRole('textbox',{name:'Search repositories',exact:true});await expect(search).toBeFocused();await expect(list.locator('.repo-option')).toHaveCount(5);await expect(list.locator('.repo-option strong').first()).toHaveText('project-0');await expect(list).toContainText('1–5 of 7 repositories');await expect(list.locator('.repo-page')).not.toContainText('Reading status…');
  const firstPageIds=new Set(fixture.catalog.workspaces[0].memberships.filter((entry:{name:string})=>['project-0','project-6','project-5','project-4','project-3'].includes(entry.name)).map((entry:{id:string})=>entry.id));expect(statusIds.every(id=>firstPageIds.has(id))).toBe(true);expect(statusIds.length).toBeLessThanOrEqual(5);statusIds.length=0;
  await list.getByRole('button',{name:'Next repository page',exact:true}).click();await expect(list.locator('.repo-option')).toHaveCount(2);await expect(list).toContainText('Page 2 of 2');await expect(list.locator('.repo-page')).not.toContainText('Reading status…');expect(statusIds.length).toBeLessThanOrEqual(2);await expect(page.locator('.repo-picker')).toContainText('project-6');
  await search.fill('PROJECT-1');await expect(list.locator('.repo-option')).toHaveCount(1);await expect(list.locator('.repo-option strong')).toHaveText('project-1');await expect(list.getByRole('navigation')).toHaveCount(0);await search.fill('TEAM-A');await expect(list.locator('.repo-option strong')).toHaveText('project-1');await expect(list.locator('.repo-option-path')).toContainText('team-a');
  await search.fill('unmatched-repository');await expect(list.locator('.repo-option')).toHaveCount(0);await expect(list).toContainText('No matching repositories.');await list.getByRole('button',{name:'Clear repository search',exact:true}).click();await expect(list.locator('.repo-option')).toHaveCount(5);await expect(list).toContainText('Page 1 of 2');await page.screenshot({path:testInfo.outputPath('repository-picker-five-and-search.png')});
  await list.getByRole('button',{name:'Next repository page',exact:true}).click();await list.getByRole('button',{name:'Pin project-1',exact:true}).click();await expect(list).toContainText('Page 1 of 2');await expect(list.locator('.repo-option strong').first()).toHaveText('project-1');await expect(page.locator('.repo-picker')).toContainText('project-6');
  await search.fill('project-2');
  await search.press('ArrowDown');
  await expect(list.locator('.repo-option-main')).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(search).toBeFocused();
  await search.press('Enter');
  await expect(page.locator('.repo-picker')).toContainText('project-2');await expect(page.locator('.commit-row')).toContainText('Picker project 2');
});

test('repository picker opens the selected page and keeps search and pagination through language changes',async({page})=>{
  test.setTimeout(150000);const fixture=pickerFixture('picker-active-page',[0,1,2,3,4,5]);await connectRealCore(page,fixture.state);await page.goto('/');await expect(page.locator('.repo-picker')).toContainText('project-6');await page.locator('.repo-picker').click();const list=page.locator('.repo-list');await expect(list).toContainText('Page 2 of 2');await expect(list.locator('.repo-option.active')).toContainText('project-6');await expect(list.locator('.repo-option')).toHaveCount(2);
  await changeLanguageThroughSettings(page,'th');await expect(list).toContainText('หน้า 2 จาก 2');await expect(list.locator('.repo-option.active')).toContainText('project-6');const search=list.getByRole('textbox',{name:'ค้นหา repository',exact:true});await search.fill('project-4');await expect(list.locator('.repo-option')).toHaveCount(1);await changeLanguageThroughSettings(page,'en');await expect(list.getByRole('textbox',{name:'Search repositories',exact:true})).toHaveValue('project-4');await expect(list.locator('.repo-option strong')).toHaveText('project-4');await expect(page.locator('.repo-picker')).toContainText('project-6');
});

test('submodule Working changes separates dirty child files from a reviewed parent pointer commit',async({page},testInfo)=>{
  test.setTimeout(180000);const repo=join(folder,'submodule-ux-parent'),source=join(folder,'submodule-ux-source');for(const path of [repo,source]){mkdirSync(path);git(path,['init','-b','main']);writeFileSync(join(path,'file.txt'),'base\n');git(path,['add','.']);git(path,['commit','-m','Submodule UX base']);}git(repo,['-c','protocol.file.allow=always','submodule','add',source,'_dags']);git(repo,['commit','-am','Record child']);const child=join(repo,'_dags'),recorded=git(child,['rev-parse','HEAD']);writeFileSync(join(child,'file.txt'),'committed child\n');git(child,['commit','-am','Child commit']);const next=git(child,['rev-parse','HEAD']);writeFileSync(join(child,'file.txt'),'uncommitted child files\n');writeFileSync(join(child,'notes.txt'),'untracked notes\n');
  await connectRealCore(page,join(folder,'submodule-ux.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.locator('.working-row').click();const sub=page.locator('.working-submodule');await expect(sub).toContainText('Commit changed');await expect(sub).toContainText('Uncommitted changes inside');await expect(sub).toContainText(recorded.slice(0,8));await expect(sub).toContainText(next.slice(0,8));await expect(sub.getByRole('button',{name:'Open submodule',exact:true})).toHaveClass(/primary/);await sub.getByRole('button',{name:'Stage pointer…',exact:true}).click();const review=sub.getByRole('region',{name:'Review submodule pointer',exact:true});await expect(review).toContainText('Updates the parent index only.');await expect(review).toContainText('stay outside the parent commit');expect(git(repo,['rev-parse',':_dags'])).toBe(recorded);await page.screenshot({path:testInfo.outputPath('submodule-dirty-pointer-review.png')});await review.getByRole('button',{name:'Stage pointer',exact:true}).click();await expect(page.getByRole('region',{name:'Staged files',exact:true}).locator('.changed-file')).toHaveCount(1,{timeout:45000});expect(git(repo,['rev-parse',':_dags'])).toBe(next);expect(readFileSync(join(child,'file.txt'),'utf8')).toBe('uncommitted child files\n');
  await page.getByLabel('Summary',{exact:true}).fill('Update child pointer');await page.getByRole('button',{name:'Review commit',exact:true}).click();await expect(page.getByRole('button',{name:'Commit staged changes',exact:true})).toBeEnabled();await page.getByRole('button',{name:'Commit staged changes',exact:true}).click();await expect(page.getByRole('region',{name:'Staged files',exact:true}).locator('.changed-file')).toHaveCount(0,{timeout:45000});expect(git(repo,['rev-parse','HEAD:_dags'])).toBe(next);expect(readFileSync(join(child,'file.txt'),'utf8')).toBe('uncommitted child files\n');expect(readFileSync(join(child,'notes.txt'),'utf8')).toBe('untracked notes\n');await sub.getByRole('button',{name:'Open submodule',exact:true}).click();await expect(page.locator('.repo-picker')).toContainText('_dags');await page.locator('.working-row').click();await expect(page.getByRole('region',{name:'Unstaged files',exact:true}).locator('.changed-file')).toHaveCount(2);expect(git(child,['rev-parse','HEAD'])).toBe(next);
});

test('submodule pointer context menu stages and unstages without moving the child checkout',async({page})=>{
  test.setTimeout(150000);const repo=join(folder,'pointer-menu-parent'),source=join(folder,'pointer-menu-source');for(const path of [repo,source]){mkdirSync(path);git(path,['init','-b','main']);git(path,['commit','--allow-empty','-m','Pointer menu base']);}git(repo,['-c','protocol.file.allow=always','submodule','add',source,'module']);git(repo,['commit','-am','Record module']);const child=join(repo,'module'),recorded=git(child,['rev-parse','HEAD']);git(child,['commit','--allow-empty','-m','Child next']);let next=git(child,['rev-parse','HEAD']);await connectRealCore(page,join(folder,'pointer-menu.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.locator('.working-row').click();const row=page.getByRole('region',{name:'Unstaged files',exact:true}).locator('.changed-file');
  // The modal must open before the real preview finishes, without depending on
  // the separately loaded detail inspector. Cancel while loading never writes.
  await page.evaluate(async()=>{const {api}=await import('/src/api.ts');const original=api.previewSubmodulePointer;const gate=new Promise<void>(resolve=>{(window as unknown as {releasePointerPreview:()=>void}).releasePointerPreview=resolve;});api.previewSubmodulePointer=async(...args)=>{await gate;return original(...args);};});
  await page.getByRole('button',{name:'Stage submodule pointer',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Stage submodule pointer',exact:true});await expect(dialog).toBeVisible();await expect(dialog).toContainText('Reading parent index');await expect(dialog.getByRole('button',{name:'Stage pointer',exact:true})).toBeDisabled();
  await page.keyboard.press('Escape');await expect(dialog).toBeHidden();expect(git(repo,['rev-parse',':module'])).toBe(recorded);await page.evaluate(()=>(window as unknown as {releasePointerPreview:()=>void}).releasePointerPreview());
await row.click({button:'right'});await row.dispatchEvent('pointerdown',{button:2});await expect(page.getByRole('menuitem',{name:'Stage pointer…',exact:true})).toBeVisible();await page.getByRole('menuitem',{name:'Stage pointer…',exact:true}).click();let review=page.getByRole('region',{name:'Review submodule pointer',exact:true});await expect(review).toContainText(next.slice(0,12),{timeout:45000});
  git(child,['commit','--allow-empty','-m','Child changed after preview']);next=git(child,['rev-parse','HEAD']);
  await review.getByRole('button',{name:'Stage pointer',exact:true}).click();await expect(review.getByRole('alert')).toBeVisible();expect(git(repo,['rev-parse',':module'])).toBe(recorded);
  await review.getByRole('button',{name:'Check again',exact:true}).click();await expect(review).toContainText(next.slice(0,12));await expect(review.getByRole('button',{name:'Stage pointer',exact:true})).toBeEnabled();await review.getByRole('button',{name:'Cancel',exact:true}).click();expect(git(repo,['rev-parse',':module'])).toBe(recorded);await row.click({button:'right'});await page.getByRole('menuitem',{name:'Stage pointer…',exact:true}).click();await page.getByRole('region',{name:'Review submodule pointer',exact:true}).getByRole('button',{name:'Stage pointer',exact:true}).click();const staged=page.getByRole('region',{name:'Staged files',exact:true}).locator('.changed-file');await expect(staged).toHaveCount(1,{timeout:45000});await staged.click({button:'right'});await page.getByRole('menuitem',{name:'Unstage pointer…',exact:true}).click();review=page.getByRole('region',{name:'Review submodule pointer',exact:true});await expect(review).toContainText(recorded.slice(0,12));await review.getByRole('button',{name:'Unstage pointer',exact:true}).click();await expect(staged).toHaveCount(0,{timeout:45000});expect(git(repo,['rev-parse',':module'])).toBe(recorded);expect(git(child,['rev-parse','HEAD'])).toBe(next);await row.dblclick();await expect(page.locator('.repo-picker')).toContainText('module');expect(git(child,['rev-parse','HEAD'])).toBe(next);
});

test('branch submodules stay visible when clean and follow each parent branch without moving the child', async ({page},testInfo)=>{
  test.setTimeout(150000);
  const repo=join(folder,'branch-modules-parent'),source=join(folder,'branch-modules-source');
  for(const path of [repo,source]){mkdirSync(path);git(path,['init','-b','main']);git(path,['commit','--allow-empty','-m','Branch modules base']);}
  git(source,['commit','--allow-empty','-m','Child first']);const first=git(source,['rev-parse','HEAD']);
  git(source,['commit','--allow-empty','-m','Child second']);const second=git(source,['rev-parse','HEAD']);
  git(repo,['-c','protocol.file.allow=always','submodule','add',source,'module']);const child=join(repo,'module');
  git(child,['checkout','--detach',first]);git(repo,['commit','-am','Record first child']);
  git(repo,['checkout','-b','develop']);git(child,['checkout','--detach',second]);git(repo,['commit','-am','Record second child']);
  git(repo,['checkout','main']);git(child,['checkout','--detach',first]);
  await connectRealCore(page,join(folder,'branch-modules.json'));await page.goto('/');
  await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();
  const group=page.getByRole('region',{name:'Branch submodules',exact:true});
  await expect(group.locator('.graph-submodules-context')).toHaveText('main');
  await expect(group.locator('.branch-submodule-row')).toHaveCount(1);
  await expect(group).toContainText('Files inside are clean');await expect(group).not.toContainText('Commit changed');
  await expect(page.locator('.working-row')).toContainText('Your working tree is clean');
  await page.screenshot({path:testInfo.outputPath('branch-submodules-clean.png')});
  await group.getByRole('button',{name:/Manage submodule/}).click();
  await expect(group.locator('.submodule-summary')).toContainText(first.slice(0,8));
  await expect(group.getByRole('button',{name:'Stage pointer…',exact:true})).toHaveCount(0);
  await group.getByRole('button',{name:'Back',exact:true}).click();
  git(repo,['checkout','develop']);await page.getByRole('button',{name:'Refresh',exact:true}).click();
  await expect(group.locator('.graph-submodules-context')).toHaveText('develop');
  await expect(group).toContainText('Commit changed');expect(git(child,['rev-parse','HEAD'])).toBe(first);
  await group.locator('.branch-submodule-row').click({button:'right'});
  const summary=group.locator('.submodule-summary');await expect(summary).toContainText(second.slice(0,8));await expect(summary).toContainText(first.slice(0,8));
  expect((await page.getByLabel('Commit history',{exact:true}).boundingBox())!.height).toBeGreaterThan(100);
  await expect(group.getByRole('button',{name:'Stage pointer…',exact:true})).toBeInViewport();
  await expect(group.getByRole('button',{name:'Restore recorded…',exact:true})).toBeInViewport();
  await page.screenshot({path:testInfo.outputPath('branch-submodules.png')});
  await group.getByRole('button',{name:'Stage pointer…',exact:true}).click();
  await expect(group.getByRole('region',{name:'Review submodule pointer',exact:true})).toContainText(first.slice(0,12));
  expect(git(repo,['rev-parse',':module'])).toBe(second); // Opening review never stages.
  await group.getByRole('region',{name:'Review submodule pointer',exact:true}).getByRole('button',{name:'Cancel',exact:true}).click();
  await group.getByRole('button',{name:'Stage pointer…',exact:true}).click();
  await group.getByRole('region',{name:'Review submodule pointer',exact:true}).getByRole('button',{name:'Stage pointer',exact:true}).click();
  await expect(group.locator('.branch-submodule-row')).toContainText('Pointer staged',{timeout:45000});
  expect(git(repo,['rev-parse',':module'])).toBe(first);expect(git(repo,['rev-parse','HEAD:module'])).toBe(second);expect(git(child,['rev-parse','HEAD'])).toBe(first);
  await group.getByRole('button',{name:/Manage submodule/}).click();
  await group.getByRole('button',{name:'Unstage pointer…',exact:true}).click();
  await group.getByRole('region',{name:'Review submodule pointer',exact:true}).getByRole('button',{name:'Unstage pointer',exact:true}).click();
  await expect(group.locator('.branch-submodule-row')).toContainText('Commit changed',{timeout:45000});
  await expect(group).not.toContainText('Pointer staged');expect(git(repo,['rev-parse',':module'])).toBe(second);
  await group.locator('.graph-submodules-heading > button').first().click();
  await expect(group.locator('.branch-submodule-row')).toHaveCount(0);
  await group.locator('.graph-submodules-heading > button').first().click();
  await expect(group.locator('.branch-submodule-row')).toHaveCount(1);
  await group.locator('.branch-submodule-open').click();await expect(page.locator('.repo-picker')).toContainText('module');
  expect(git(child,['rev-parse','HEAD'])).toBe(first);expect(git(repo,['symbolic-ref','--short','HEAD'])).toBe('develop');
  await expect(page.getByRole('region',{name:'Branch submodules',exact:true})).toContainText('No submodules recorded in this checkout.');
});

test('late submodule discovery cannot replace the next branch context',async({page})=>{
  test.setTimeout(120000);const repo=join(folder,'late-module-parent'),source=join(folder,'late-module-source');
  for(const path of [repo,source]){mkdirSync(path);git(path,['init','-b','main']);git(path,['commit','--allow-empty','-m','Late discovery base']);}
  git(repo,['-c','protocol.file.allow=always','submodule','add',source,'module']);git(repo,['commit','-am','Record module']);
  git(repo,['branch','develop']);
  await connectRealCore(page,join(folder,'late-module.json'));
  await page.addInitScript(()=>{
    const w=window as unknown as {__TAURI_INTERNALS__:{invoke:(command:string,args:unknown)=>Promise<unknown>};snapshotHeld?:boolean;releaseSnapshot?:()=>void};
    const original=w.__TAURI_INTERNALS__.invoke;let first=true;
    w.__TAURI_INTERNALS__.invoke=async(command,args)=>{
      const value=await original(command,args);
      if(command==='submodule_snapshot'&&first){first=false;w.snapshotHeld=true;await new Promise<void>(resolve=>{w.releaseSnapshot=resolve;});}
      return value;
    };
  });
  await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>(window as unknown as {snapshotHeld?:boolean}).snapshotHeld)).toBe(true);
  const group=page.getByRole('region',{name:'Branch submodules',exact:true});await expect(group).toContainText('Reading branch submodules…');
  git(repo,['checkout','develop']);await page.getByRole('button',{name:'Refresh',exact:true}).click();
  await expect(group.locator('.graph-submodules-context')).toHaveText('develop');await expect(group.locator('.branch-submodule-row')).toHaveCount(1);
  await group.getByRole('button',{name:/Manage submodule/}).click();await expect(group.locator('.submodule-summary')).toBeVisible();
  await page.evaluate(()=>(window as unknown as {releaseSnapshot?:()=>void}).releaseSnapshot?.());
  await expect(group.locator('.graph-submodules-context')).toHaveText('develop');await expect(group.locator('.submodule-summary')).toBeVisible();
  expect(git(repo,['symbolic-ref','--short','HEAD'])).toBe('develop');
});

function divergedPullFixture(name:string){
  const repo=join(folder,`${name}-local`),bare=join(folder,`${name}.git`),writer=join(folder,`${name}-writer`);
  mkdirSync(repo);git(repo,['init','-b','develop']);git(folder,['init','--bare',bare]);
  writeFileSync(join(repo,'base.txt'),'shared base\n');git(repo,['add','.']);git(repo,['commit','-m','Shared pull base']);const base=git(repo,['rev-parse','HEAD']);
  git(repo,['remote','add','origin',bare]);git(repo,['push','-u','origin','develop']);git(folder,['clone','--branch','develop',bare,writer]);
  writeFileSync(join(repo,'local.txt'),'local work preserved\n');git(repo,['add','.']);git(repo,['commit','-m','Local independent commit']);const local=git(repo,['rev-parse','HEAD']);
  for(let i=1;i<=4;i++){writeFileSync(join(writer,'remote.txt'),`incoming revision ${i}\n`);git(writer,['add','.']);git(writer,['commit','-m',`Incoming ${i}`]);}
  git(writer,['push','origin','develop']);return {repo,base,local,remote:git(writer,['rev-parse','HEAD'])};
}

test('diverged Pull reviews and finishes a merge preserving both tips instead of showing zero paths',async({page},testInfo)=>{
  test.setTimeout(240000);const f=divergedPullFixture('diverged-pull');let fetches=0;
  await connectRealCore(page,join(folder,'diverged-pull.json'),command=>{if(command==='fetch_remote')fetches++;});await page.goto('/');
  await page.getByLabel('Add an existing repository').fill(f.repo);await page.getByRole('button',{name:'Open',exact:true}).click();
  const index=readFileSync(join(f.repo,'.git/index'));await page.locator('.sync-pull').click();const panel=page.locator('.sync-review');
  await expect(panel).toContainText('1 local commit · 4 incoming commits',{timeout:45000});await expect(panel).toContainText(f.remote.slice(0,12));await expect(panel).not.toContainText('0 paths change');await expect(panel.getByRole('button',{name:'Pull into develop',exact:true})).toHaveCount(0);
  await page.screenshot({path:testInfo.outputPath('diverged-pull-review.png')});
  await panel.getByRole('button',{name:'Review merge…',exact:true}).click();
  await expect(panel.getByRole('button',{name:'Start merge',exact:true})).toBeEnabled({timeout:45000});await expect(panel).toContainText('origin/develop');await expect(panel.locator('.branch-preview-files')).toContainText('remote.txt');
  expect(git(f.repo,['rev-parse','HEAD'])).toBe(f.local);expect(existsSync(join(f.repo,'.git/MERGE_HEAD'))).toBe(false);expect(readFileSync(join(f.repo,'.git/index'))).toEqual(index);
  await panel.getByRole('button',{name:'Back',exact:true}).click();await expect(panel.getByRole('button',{name:'Review merge…',exact:true})).toBeVisible();expect(fetches).toBe(1);
  await panel.getByRole('button',{name:'Review merge…',exact:true}).click();await panel.getByRole('button',{name:'Start merge',exact:true}).click();
  const inspector=page.getByLabel('Merge working changes',{exact:true});await expect(inspector).toBeVisible({timeout:45000});expect(git(f.repo,['rev-parse','HEAD'])).toBe(f.local);
  await inspector.getByRole('button',{name:'Review merge commit',exact:true}).click();await inspector.getByRole('button',{name:'Finish merge',exact:true}).click();
  await expect(page.locator('.working-row')).toContainText('Your working tree is clean',{timeout:45000});expect(git(f.repo,['show','-s','--format=%P','HEAD'])).toBe(`${f.local} ${f.remote}`);expect(readFileSync(join(f.repo,'local.txt'),'utf8')).toBe('local work preserved\n');expect(readFileSync(join(f.repo,'remote.txt'),'utf8')).toBe('incoming revision 4\n');expect(git(f.repo,['branch','--show-current'])).toBe('develop');
});

test('diverged Pull merge handoff refuses changed branches, dirty work and moved remote refs',async({page})=>{
  test.setTimeout(240000);const f=divergedPullFixture('diverged-pull-guards');
  await connectRealCore(page,join(folder,'diverged-pull-guards.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(f.repo);await page.getByRole('button',{name:'Open',exact:true}).click();
  const panel=page.locator('.sync-review');await page.locator('.sync-pull').click();await expect(panel.getByRole('button',{name:'Review merge…',exact:true})).toBeEnabled({timeout:45000});
  git(f.repo,['checkout','-b','other']);await panel.getByRole('button',{name:'Review merge…',exact:true}).click();await expect(panel.getByRole('alert')).toContainText('Branch or upstream changed',{timeout:45000});await expect(panel.getByRole('button',{name:'Start merge',exact:true})).toBeDisabled();expect(existsSync(join(f.repo,'.git/MERGE_HEAD'))).toBe(false);
  await panel.getByRole('button',{name:'Back',exact:true}).click();await panel.getByRole('button',{name:'Close',exact:true}).click();git(f.repo,['checkout','develop']);writeFileSync(join(f.repo,'local.txt'),'uncommitted work\n');await page.getByRole('button',{name:'Refresh',exact:true}).click();
  await page.locator('.sync-pull').click();await panel.getByRole('button',{name:'Review merge…',exact:true}).click();await expect(panel).toContainText('Commit or preserve uncommitted work',{timeout:45000});await expect(panel.getByRole('button',{name:'Start merge',exact:true})).toBeDisabled();await panel.getByRole('button',{name:'Review working changes',exact:true}).click();
  expect(readFileSync(join(f.repo,'local.txt'),'utf8')).toBe('uncommitted work\n');expect(git(f.repo,['stash','list'])).toBe('');expect(existsSync(join(f.repo,'.git/MERGE_HEAD'))).toBe(false);
  git(f.repo,['restore','--','local.txt']);await page.getByRole('button',{name:'Refresh',exact:true}).click();await page.locator('.sync-pull').click();await expect(panel.getByRole('button',{name:'Review merge…',exact:true})).toBeEnabled({timeout:45000});
  git(f.repo,['update-ref','refs/remotes/origin/develop',f.base]);await panel.getByRole('button',{name:'Review merge…',exact:true}).click();await expect(panel.getByRole('alert')).toContainText('source ref moved',{timeout:45000});await expect(panel.getByRole('button',{name:'Start merge',exact:true})).toBeDisabled();expect(git(f.repo,['rev-parse','HEAD'])).toBe(f.local);expect(existsSync(join(f.repo,'.git/MERGE_HEAD'))).toBe(false);
});

test('annotated version tag is created at the selected old commit and only that tag is published',async({page},testInfo)=>{
 test.setTimeout(180000);const repo=join(folder,'version-tag-ui'),bare=join(folder,'version-tag-ui.git');mkdirSync(repo);git(repo,['init','-b','main']);git(repo,['config','user.name','Version User']);git(repo,['config','user.email','version@example.invalid']);git(repo,['config','commit.gpgsign','false']);writeFileSync(join(repo,'file.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Version base']);const base=git(repo,['rev-parse','HEAD']);writeFileSync(join(repo,'file.txt'),'second\n');git(repo,['commit','-am','Version next']);const head=git(repo,['rev-parse','HEAD']);git(repo,['tag','not-published']);for(const tag of ['v1.0.0','v2.0.0','v3.0.0','v4.0.0','v9.0.0','v10.0.0'])git(repo,['tag',tag]);git(folder,['init','--bare',bare]);git(repo,['remote','add','origin',bare]);writeFileSync(join(repo,'file.txt'),'working edits\n');const index=readFileSync(join(repo,'.git/index'));
 await connectRealCore(page,join(folder,'version-tag-ui.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.locator(`button#commit-${base}`).click({button:'right'});await page.getByRole('menuitem',{name:'Create tag…',exact:true}).click();const panel=page.getByLabel('Version tag review',{exact:true});const existing=panel.getByRole('region',{name:'Existing tags',exact:true});await expect(existing.locator('li')).toHaveCount(5);await expect(existing.locator('li').first()).toContainText('v10.0.0');await existing.getByRole('button',{name:'Next',exact:true}).click();await expect(existing.locator('li')).toHaveCount(2);await existing.getByLabel('Search existing tags',{exact:true}).fill('v1.0.0');await expect(existing.locator('li')).toHaveCount(1);await expect(existing).toContainText('v1.0.0');await existing.getByLabel('Search existing tags',{exact:true}).fill('absent');await expect(existing).toContainText('No matching tags.');await existing.getByLabel('Search existing tags',{exact:true}).fill('');await panel.getByLabel('Tag name',{exact:true}).fill('v1.0.0');await expect(panel).toContainText('This tag name already exists.');await expect(panel.getByRole('button',{name:'Review tag',exact:true})).toBeDisabled();await panel.getByLabel('Tag name',{exact:true}).fill('v1.2.0');await panel.getByLabel('Annotation (optional; defaults to tag name)',{exact:true}).fill('Release 1.2.0');await panel.getByRole('button',{name:'Review tag',exact:true}).click();await expect(panel).toContainText(base.slice(0,12));expect(git(repo,['tag','--list','v1.2.0'])).toBe('');await panel.getByRole('button',{name:'Create reviewed tag',exact:true}).click();await expect(panel).toContainText('Tag created: v1.2.0',{timeout:45000});expect(git(repo,['rev-parse','v1.2.0^{commit}'])).toBe(base);const object=git(repo,['rev-parse','refs/tags/v1.2.0']);expect(object).not.toBe(base);
 await panel.getByRole('button',{name:'Push tag…',exact:true}).click();await panel.getByRole('button',{name:'Check destination & review',exact:true}).click();await expect(panel).toContainText(object);await page.screenshot({path:testInfo.outputPath('version-tag-publish.png')});await panel.getByRole('button',{name:'Push reviewed tag',exact:true}).click();await expect(panel).toHaveCount(0,{timeout:45000});expect(git(bare,['for-each-ref','--format=%(refname)'])).toBe('refs/tags/v1.2.0');expect(git(bare,['rev-parse','refs/tags/v1.2.0'])).toBe(object);expect(git(repo,['rev-parse','HEAD'])).toBe(head);expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('working edits\n');expect(readFileSync(join(repo,'.git/index'))).toEqual(index);
 const pushedBadge = page.locator('[data-ref-name="refs/tags/v1.2.0"] [data-tag-publication="published"]');
 await expect(pushedBadge).toHaveAttribute('title', 'Published on origin');
 await expect(page.locator('[data-ref-name="refs/tags/v10.0.0"] [data-tag-publication="unpublished"]'))
   .toHaveAttribute('title', 'Not published on origin');
 await page.locator(`button#commit-${base}`).click({button:'right'});await page.getByRole('menuitem',{name:'Push tag v1.2.0…',exact:true}).click();await panel.getByRole('button',{name:'Check destination & review',exact:true}).click();await expect(panel).toContainText('Already published at the same tag object.');await panel.getByRole('button',{name:'Verify published tag',exact:true}).click();await expect(panel).toHaveCount(0,{timeout:45000});
});

for(const provider of ['github','gitlab'] as const)test(`provider transport UI ${provider} creates and opens an existing request without secrets in the form`,async({page},testInfo)=>{
 test.setTimeout(120000);const repo=join(folder,`hosting-${provider}`);mkdirSync(repo);git(repo,['init','-b','feature/demo']);git(repo,['commit','--allow-empty','-m','Hosted source']);const oid=git(repo,['rev-parse','HEAD']);git(repo,['remote','add','origin',`git@${provider}.com:team/project.git`]);git(repo,['update-ref','refs/remotes/origin/release',oid]);await connectRealCore(page,join(folder,`hosting-${provider}.json`));
 let needsPublication=provider==='github';let connected=false,postCount=0,existing:Record<string,unknown>|null=null;let lastPreview:Record<string,unknown>|null=null;let outcomeReceipt:Record<string,unknown>={};
 await page.exposeFunction('gitnovaProviderFixture',async(command:string,args:Record<string,unknown>)=>{
  const selection=(args.selection??(args.request as Record<string,unknown>)?.selection) as Record<string,unknown>;
  const context={selection,provider,origin:`https://${provider}.com`,project:'team/project',account:connected?'alice':null};
  if(command==='hosting_context')return context;if(command==='connect_hosting'){connected=true;return {...context,account:'alice'};}if(command==='disconnect_hosting'){connected=false;return {...context,account:null};}
  if(command==='preview_hosting'){const request={...(args.request as Record<string,unknown>),targetProject:'team/project',targetBranch:(args.request as Record<string,unknown>).targetBranch||'develop'};lastPreview={request,context,sourceProjectId:'42',targetProjectId:'42',sourceOid:oid,targetOid:'b'.repeat(40),existing,needsPush:needsPublication,blockedReason:needsPublication?'Publish the selected source branch revision before creating a request.':null,token:'provider-fixture-review'};return lastPreview;}
  if(command==='create_hosting'){const request=(lastPreview!.request as Record<string,unknown>);const created=!existing;if(!existing){postCount++;existing={id:'700',number:17,title:request.title,body:request.body,state:provider==='github'?'open':'opened',draft:request.draft,url:`https://${provider}.com/team/project/${provider==='github'?'pull/':'-/merge_requests/'}17`,sourceBranch:'feature/demo',targetBranch:request.targetBranch,sourceOid:oid};}return {receipt:{...outcomeReceipt,planned:{type:'hosting',preview:lastPreview}},changeRequest:existing,created};}
  throw new Error('Unexpected provider fixture operation');
 });
 await page.addInitScript(()=>{const w=window as unknown as {__TAURI_INTERNALS__:{invoke:(command:string,args:unknown)=>Promise<unknown>};gitnovaProviderFixture:(command:string,args:unknown)=>Promise<unknown>};const original=w.__TAURI_INTERNALS__.invoke;w.__TAURI_INTERNALS__.invoke=(command,args)=>['hosting_context','connect_hosting','disconnect_hosting','preview_hosting','create_hosting'].includes(command)?w.gitnovaProviderFixture(command,args):original(command,args);});
 await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();const catalog=await page.evaluate(()=>((window as unknown as {__TAURI_INTERNALS__:{invoke:(c:string,a:unknown)=>Promise<Catalog>}}).__TAURI_INTERNALS__.invoke('catalog',{})));const membership=catalog.workspaces[0].memberships[0];outcomeReceipt={id:'provider-ui-receipt',membershipId:membership.id,repositoryId:membership.repositoryId,worktreeId:membership.worktreeId,status:'succeeded',kind:'create_change_request',summary:'Provider request result verified',headBefore:oid,headAfter:oid,startedAt:1,finishedAt:2,recovery:null,graphAction:null,submodule:null,merge:null};
 const open=async()=>{await page.locator(`button#commit-${oid}`).click({button:'right'});await page.getByRole('menuitem',{name:'Create / open PR or MR for feature/demo…',exact:true}).click();};await open();const panel=page.getByLabel('Hosted request review',{exact:true});await expect(panel.getByLabel('Source branch (changes from)',{exact:true})).toHaveValue('feature/demo');await expect(panel.getByLabel('Target branch (merge into)',{exact:true})).toBeVisible();await expect(panel.getByLabel('Request direction',{exact:true})).toContainText('Default branch (resolved on review)');const targetPicker=panel.getByRole('combobox',{name:'Target branch (merge into)',exact:true});
 await targetPicker.selectOption('release');
 const project=panel.getByLabel('Target project (optional)',{exact:true});
 await project.fill('another/project');
 await expect(targetPicker).toHaveValue('');
 await expect(targetPicker.getByRole('option',{name:'release',exact:true})).toHaveCount(0);
 await targetPicker.selectOption({label:'Enter branch name…'});
 await panel.getByLabel('Target branch name',{exact:true}).fill('upstream-release');
 await expect(panel.getByLabel('Request direction',{exact:true})).toContainText('feature/demo → upstream-release');
 await project.fill('');
 await targetPicker.selectOption('release');await expect(panel.getByLabel('Request direction',{exact:true})).toContainText('feature/demo → release');await page.screenshot({path:testInfo.outputPath(`hosting-${provider}-direction-before-connect.png`)});await panel.getByRole('button',{name:'Connect account…',exact:true}).click();await expect(panel.getByLabel('Target branch (merge into)',{exact:true})).toHaveValue('release');await panel.getByLabel('Request title',{exact:true}).fill(`Ready ${provider}`);await panel.getByLabel('Request description',{exact:true}).fill('Description from GitNova');await panel.getByLabel('Draft',{exact:true}).check();await panel.getByRole('button',{name:'Review request',exact:true}).click();
 if(provider==='github'){
  await panel.getByRole('button',{name:'Review source branch push…',exact:true}).click();const push=page.locator('.ref-manager');await expect(push.getByLabel('Remote',{exact:true})).toHaveValue('origin');await expect(push.getByLabel('Destination branch',{exact:true})).toHaveValue('feature/demo');await push.getByRole('button',{name:'Back',exact:true}).click();await push.getByRole('button',{name:'Back to commit actions',exact:true}).click();await expect(panel.getByLabel('Request title',{exact:true})).toHaveValue('Ready github');await expect(panel.getByLabel('Request description',{exact:true})).toHaveValue('Description from GitNova');await expect(panel.getByLabel('Draft',{exact:true})).toBeChecked();expect(postCount).toBe(0);
  // Transport-only fixture now reports publication; the user still explicitly reviews and creates.
  needsPublication=false;await panel.getByRole('button',{name:'Review request',exact:true}).click();
 }
 await expect(panel).toContainText('team/project:feature/demo → team/project:release');await expect(panel.locator('input[type=password]')).toHaveCount(0);expect(postCount).toBe(0);await page.screenshot({path:testInfo.outputPath(`hosting-${provider}-review.png`)});await panel.getByRole('button',{name:provider==='github'?'Create pull request':'Create merge request',exact:true}).click();await expect(panel).toContainText('Request created · #17');await expect(panel).toContainText('Description from GitNova');expect(postCount).toBe(1);await panel.getByRole('button',{name:'Close',exact:true}).click();
 await open();await panel.getByLabel('Target branch (merge into)',{exact:true}).selectOption('release');await panel.getByRole('button',{name:'Review request',exact:true}).click();await expect(panel).toContainText('An open request already exists: #17');await panel.getByRole('button',{name:'Open existing request',exact:true}).click();await expect(panel).toContainText('Existing request opened · #17');expect(postCount).toBe(1);expect(git(repo,['rev-parse','HEAD'])).toBe(oid);expect(git(repo,['branch','--show-current'])).toBe('feature/demo');
});

test('promote selected files in Changes previews a no-op and explicitly publishes only the selected file', async ({page}, testInfo) => {
  test.setTimeout(180000);
  const {repo, bare, tip, base} = await managementFixture(page, 'promotion-dialog');
  git(repo, ['push', 'origin', 'feature/manage', 'feature/manage:refs/heads/equal']);
  git(repo, ['fetch', 'origin']);
  await page.getByRole('button', {name: 'Refresh', exact: true}).click();
  await page.locator(`button#commit-${tip}`).click();
  await page.getByRole('button', {name: 'Promote selected files…', exact: true}).click();
  const dialog = page.getByRole('dialog', {name: 'Promote selected files'});
  await expect(dialog.getByRole('checkbox', {name: 'file.txt', exact: true})).toBeChecked();
  await expect(dialog.getByLabel('Remote', {exact: true})).toHaveValue('origin');
  await dialog.getByLabel('Source branch', {exact: true}).selectOption('feature/manage');
  await dialog.getByLabel('Target branch', {exact: true}).selectOption('equal');
  await dialog.getByRole('button', {name: 'Preview promotion', exact: true}).click();
  await expect(dialog.getByRole('status')).toContainText('Selected files already match the destination', {timeout: 45000});
  await expect(dialog.getByRole('button', {name: 'Publish review branch', exact: true})).toHaveCount(0);
  await dialog.getByRole('button', {name: 'Edit selection', exact: true}).click();

  await dialog.getByLabel('Target branch', {exact: true}).selectOption('main');
  await dialog.getByLabel('New review branch', {exact: true}).fill('promote/file');
  await dialog.getByLabel('After publishing', {exact: true}).selectOption('branch');
  await dialog.getByRole('button', {name: 'Preview promotion', exact: true}).click();
  await expect(dialog.getByLabel('Promotion diff')).toContainText('+feature', {timeout: 45000});
  await expect(dialog.getByLabel('Promotion diff')).toContainText('-base');
  await expect(dialog).toContainText('Replace file');
  expect(git(bare, ['for-each-ref', '--format=%(refname)', 'refs/heads/promote/file'])).toBe('');
  const index = readFileSync(join(repo, '.git/index'));
  await dialog.screenshot({path: testInfo.outputPath('promotion-preview.png')});

  await dialog.getByRole('button', {name: 'Publish review branch', exact: true}).click();
  const published = page.getByRole('dialog', {name: 'Review branch published'});
  await expect(published).toBeVisible({timeout: 45000});
  expect(git(bare, ['show', 'promote/file:file.txt'])).toBe('feature');
  expect(git(bare, ['rev-parse', 'promote/file^'])).toBe(base);
  expect(git(bare, ['rev-parse', 'main'])).toBe(base);
  expect(git(repo, ['rev-parse', 'HEAD'])).toBe(base);
  expect(readFileSync(join(repo, '.git/index'))).toEqual(index);
  expect(readFileSync(join(repo, 'file.txt'), 'utf8')).toBe('uncommitted work stays\n');
  await expect(published.getByRole('button', {name: 'Review request', exact: true})).toHaveCount(0);
  await published.getByText('Recovery repository', {exact: true}).click();
  const recovery = await published.locator('.promotion-options code').innerText();
  expect(recovery).toContain('gitnova-promote-');
  rmSync(recovery, {recursive: true, force: true});
  await published.getByRole('button', {name: 'Close', exact: true}).click();
  await expect(published).toHaveCount(0);
});

test('stale remote deletion review refreshes only the selected graph label', async ({page}) => {
  test.setTimeout(180000);
  const {repo, bare, tip} = await managementFixture(page, 'stale-remote-delete');
  const branch = 'refs/heads/feature/manage';
  const tracking = 'refs/remotes/origin/feature/manage';
  git(repo, ['push', 'origin', 'feature/manage']);
  git(repo, ['fetch', 'origin']);
  await page.getByRole('button', {name: 'Refresh', exact: true}).click();
  const badge = page.locator(`[data-ref-name="${tracking}"]`);
  await expect(page.getByRole('button', {name: 'Refresh', exact: true})).toBeEnabled();

  const older = git(bare, ['rev-parse', 'main']);
  expect(older).not.toBe(tip);
  git(bare, ['update-ref', branch, older]);
  const openReview = async (oid: string) => {
    await page.locator(`button#commit-${oid}`).click({button: 'right'});
    await page.getByRole('menuitem', {name: 'Delete remote branch origin/feature/manage…', exact: true}).click();
  };
  const deletion = page.getByLabel('Delete remote branch', {exact: true});
  const refresh = deletion.getByRole('button', {name: 'Refresh branch label', exact: true});
  await openReview(tip);
  await expect(deletion.getByRole('alert')).toContainText('different commit');
  await expect(deletion.getByRole('button', {name: 'Delete remote branch', exact: true})).toHaveCount(0);
  expect(git(repo, ['rev-parse', tracking])).toBe(tip);
  await refresh.click();
  await expect(deletion).toHaveCount(0, {timeout: 45000});
  await expect(page.locator(`button#commit-${older}`).locator(badge)).toBeVisible();
  expect(git(bare, ['rev-parse', branch])).toBe(older);

  git(bare, ['update-ref', '-d', branch]);
  await openReview(older);
  await expect(deletion.getByRole('alert')).toContainText('no longer exists');
  await refresh.click();
  await expect(deletion).toHaveCount(0, {timeout: 45000});
  await expect(badge).toHaveCount(0);
  expect(git(repo, ['for-each-ref', '--format=%(refname)', tracking])).toBe('');
  expect(git(repo, ['rev-parse', 'feature/manage'])).toBe(tip);
  expect(git(repo, ['diff', '--', 'file.txt'])).toContain('uncommitted work stays');
});

test('graph branch deletion exposes separate local and remote reviews and keeps local work', async ({page},testInfo)=>{
 test.setTimeout(180000);const {repo,bare,tip,panel}=await managementFixture(page,'delete-graph');
 git(bare,['symbolic-ref','HEAD','refs/heads/main']);git(repo,['push','origin','feature/manage']);git(repo,['fetch','origin']);
 await page.getByRole('button',{name:'Refresh',exact:true}).click();
 await expect(page.getByRole('button',{name:'Refresh',exact:true})).toBeEnabled();await page.locator(`button#commit-${tip}`).click({button:'right'});
 await page.getByRole('menuitem',{name:'Delete remote branch origin/feature/manage…',exact:true}).click();
 const review=page.getByRole('region',{name:'Review graph action'});const deletion=page.getByLabel('Delete remote branch',{exact:true});await expect(deletion.locator('.recovery-ref')).toBeVisible({timeout:45000});const recovery=await deletion.locator('.recovery-ref').innerText();await expect(deletion).toContainText('Local branches, working files and staging stay in place.');expect(git(bare,['rev-parse','feature/manage'])).toBe(tip);
 await page.screenshot({path:testInfo.outputPath('delete-remote-branch-review.png')});
 // Hold the transport before the genuine write, so busy feedback is observable.
 await page.evaluate(async()=>{const {api}=await import('/src/api.ts');const original=api.deleteRemoteBranch;const gate=new Promise<void>(resolve=>{(window as unknown as {releaseDelete:()=>void}).releaseDelete=resolve;});api.deleteRemoteBranch=async(...args)=>{await gate;return original(...args);};});
 await deletion.getByRole('button',{name:'Delete remote branch',exact:true}).click();
 try {
  const spinner=deletion.getByRole('status').locator('.loading-spin');await expect(spinner).toBeVisible();
  await expect(spinner).toHaveCSS('display','inline-block');await expect(spinner).toHaveCSS('animation-name','loading-spin');
  const start=await spinner.evaluate(node=>getComputedStyle(node).transform);
  await expect.poll(()=>spinner.evaluate(node=>getComputedStyle(node).transform)).not.toBe(start);
  await page.emulateMedia({reducedMotion:'reduce'});await expect(spinner).toHaveCSS('animation-name','none');await expect(deletion.getByRole('status')).toContainText('Deleting remote branch…');
  await page.emulateMedia({reducedMotion:'no-preference'});await expect(spinner).toHaveCSS('animation-name','loading-spin');
 } finally {await page.evaluate(()=>(window as unknown as {releaseDelete:()=>void}).releaseDelete());}
 await expect(review).toBeHidden({timeout:45000});expect(git(bare,['for-each-ref','--format=%(refname)','refs/heads/feature/manage'])).toBe('');expect(git(repo,['rev-parse','feature/manage'])).toBe(tip);expect(git(repo,['rev-parse',recovery])).toBe(tip);expect(git(repo,['diff','--','file.txt'])).toContain('uncommitted work stays');
 await page.locator(`button#commit-${tip}`).click({button:'right'});await page.getByRole('menuitem',{name:'Delete local branch spare…',exact:true}).click();await expect(panel.getByRole('button',{name:'Delete local branch',exact:true})).toBeEnabled({timeout:30000});const localRecovery=await panel.locator('.recovery-ref').innerText();await panel.getByRole('button',{name:'Delete local branch',exact:true}).click();await expect(review).toBeHidden({timeout:30000});expect(git(repo,['branch','--list','spare'])).toBe('');expect(git(repo,['rev-parse',localRecovery])).toBe(tip);expect(git(repo,['rev-parse','feature/manage'])).toBe(tip);expect(git(repo,['diff','--','file.txt'])).toContain('uncommitted work stays');
 // Checked-out local branch gets an explicit blocker instead of switching branches.
 await page.locator('[data-ref-name="refs/heads/main"]').click({button:'right'});await page.getByRole('menuitem',{name:'Delete local branch main…',exact:true}).click();await expect(panel.getByRole('button',{name:'Delete local branch',exact:true})).toBeDisabled();await expect(panel.locator('.notice').first()).toBeVisible();expect(git(repo,['branch','--show-current'])).toBe('main');
});

test('submodule background refresh stays quiet and manual refresh preserves rows on failure',async({page})=>{
 test.setTimeout(150000);const repo=join(folder,'quiet-modules-parent'),source=join(folder,'quiet-modules-source');for(const path of [repo,source]){mkdirSync(path);git(path,['init','-b','main']);git(path,['commit','--allow-empty','-m','Quiet refresh base']);}git(repo,['-c','protocol.file.allow=always','submodule','add',source,'module']);git(repo,['commit','-am','Record module']);
 await connectRealCore(page,join(folder,'quiet-modules.json'));await page.clock.install();
 await page.addInitScript(()=>{
  const w=window as unknown as {__TAURI_INTERNALS__:{invoke:(command:string,args:unknown)=>Promise<unknown>};moduleReads:number;moduleCompleted:number;holdModules:boolean;modulesHeld:boolean;failModules:boolean;releaseModules?:()=>void};const original=w.__TAURI_INTERNALS__.invoke;w.moduleReads=0;w.moduleCompleted=0;w.holdModules=false;w.failModules=false;
  w.__TAURI_INTERNALS__.invoke=async(command,args)=>{if(command!=='submodule_snapshot')return original(command,args);w.moduleReads++;if(w.failModules)throw new Error('Test refresh unavailable');const value=await original(command,args);if(w.holdModules){w.modulesHeld=true;await new Promise<void>(resolve=>{w.releaseModules=resolve;});w.modulesHeld=false;}w.moduleCompleted++;return value;};
 });
 await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();const group=page.getByRole('region',{name:'Branch submodules',exact:true});await expect(group.locator('.branch-submodule-row')).toHaveCount(1);await expect(group).toContainText('Files inside are clean');await expect(group).not.toContainText('Reading branch submodules…');const height=(await group.boundingBox())!.height;
 const reads=await page.evaluate(()=>(window as unknown as {moduleReads:number}).moduleReads);
 // The former 15-second timer must not trigger recursive discovery.
 await page.clock.fastForward(16000);expect(await page.evaluate(()=>(window as unknown as {moduleReads:number}).moduleReads)).toBe(reads);
 await page.evaluate(()=>{(window as unknown as {holdModules:boolean}).holdModules=true;});await page.clock.fastForward(45000);await expect.poll(()=>page.evaluate(()=>(window as unknown as {modulesHeld:boolean}).modulesHeld)).toBe(true);await expect(group).not.toContainText('Reading branch submodules…');await expect(group.locator('.branch-submodule-row')).toHaveCount(1);expect((await group.boundingBox())!.height).toBe(height);
 await page.evaluate(()=>{const w=window as unknown as {holdModules:boolean;releaseModules?:()=>void};w.holdModules=false;w.releaseModules?.();});await expect.poll(()=>page.evaluate(()=>(window as unknown as {moduleCompleted:number}).moduleCompleted)).toBe(reads+1);
 // Focus/visibility events right after a read are coalesced.
 await page.evaluate(()=>{window.dispatchEvent(new Event('focus'));document.dispatchEvent(new Event('visibilitychange'));});expect(await page.evaluate(()=>(window as unknown as {moduleReads:number}).moduleReads)).toBe(reads+1);
 await page.evaluate(()=>{(window as unknown as {holdModules:boolean}).holdModules=true;});await group.getByRole('button',{name:'Refresh submodules',exact:true}).click();await expect.poll(()=>page.evaluate(()=>(window as unknown as {modulesHeld:boolean}).modulesHeld)).toBe(true);await expect(group.locator('.graph-submodules-heading .loading-spin')).toBeVisible();await expect(group).not.toContainText('Reading branch submodules…');expect((await group.boundingBox())!.height).toBe(height);
 await page.evaluate(()=>{const w=window as unknown as {holdModules:boolean;releaseModules?:()=>void};w.holdModules=false;w.releaseModules?.();});await expect(group.getByRole('button',{name:'Refresh submodules',exact:true})).toBeEnabled();
 await page.evaluate(()=>{(window as unknown as {failModules:boolean}).failModules=true;});await group.getByRole('button',{name:'Refresh submodules',exact:true}).click();await expect(group.getByRole('alert')).toContainText('Showing the last known state.');await expect(group.locator('.branch-submodule-row')).toHaveCount(1);
 writeFileSync(join(repo,'module','untracked.txt'),'Local child edit\n');await page.evaluate(()=>{(window as unknown as {failModules:boolean}).failModules=false;});await group.getByRole('button',{name:'Refresh submodules',exact:true}).click();await expect(group).toContainText('Uncommitted changes inside');await expect(group.getByRole('alert')).toHaveCount(0);
});

test('message-only Amend uses the existing composer and preserves the ordinary draft and unstaged work',async({page},testInfo)=>{
 test.setTimeout(120000);const repo=join(folder,'amend-message');mkdirSync(repo);git(repo,['init','-b','main']);writeFileSync(join(repo,'file.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Original root']);const old=git(repo,['rev-parse','HEAD']),tree=git(repo,['rev-parse','HEAD^{tree}']);writeFileSync(join(repo,'file.txt'),'unstaged stays\n');
 await connectRealCore(page,join(folder,'amend-message.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.locator('.working-row').click();const panel=page.getByRole('complementary',{name:'Working changes',exact:true});await panel.getByLabel('Summary',{exact:true}).fill('My ordinary draft');await panel.getByRole('checkbox',{name:'Amend last commit',exact:true}).check();await expect(panel.getByLabel('Summary',{exact:true})).toHaveValue('Original root');await panel.getByRole('checkbox',{name:'Amend last commit',exact:true}).uncheck();await expect(panel.getByLabel('Summary',{exact:true})).toHaveValue('My ordinary draft');await panel.getByRole('checkbox',{name:'Amend last commit',exact:true}).check();await expect(panel.getByLabel('Summary',{exact:true})).toHaveValue('Original root');await panel.getByLabel('Summary',{exact:true}).fill('Clarify original root');await panel.getByRole('button',{name:'Review amend',exact:true}).click();await expect(panel).toContainText('Message-only amend; the file tree stays unchanged.');await expect(panel).toContainText(old.slice(0,8));const recovery=await panel.locator('.amend-review .recovery-ref').innerText();await expect(panel.getByRole('button',{name:'Amend reviewed commit',exact:true})).toBeInViewport({ratio:1});await page.screenshot({path:testInfo.outputPath('amend-message-review.png')});await panel.getByRole('button',{name:'Amend reviewed commit',exact:true}).click();await expect(panel).toContainText('Last commit amended; original retained for recovery');await expect(panel.getByRole('checkbox',{name:'Amend last commit',exact:true})).not.toBeChecked();await expect(panel.getByLabel('Summary',{exact:true})).toHaveValue('My ordinary draft');expect(git(repo,['rev-parse','HEAD'])).not.toBe(old);expect(git(repo,['rev-parse','HEAD^{tree}'])).toBe(tree);expect(git(repo,['rev-parse',recovery])).toBe(old);expect(git(repo,['log','-1','--format=%B'])).toBe('Clarify original root');expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('unstaged stays\n');
});

test('Amend of fetched history requires acknowledgment and publishes no unstaged work or force push',async({page},testInfo)=>{
 test.setTimeout(120000);const repo=join(folder,'amend-referenced'),bare=join(folder,'amend-referenced.git');mkdirSync(repo);git(repo,['init','-b','main']);writeFileSync(join(repo,'file.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Original shared']);const old=git(repo,['rev-parse','HEAD']);git(folder,['init','--bare',bare]);git(repo,['remote','add','origin',bare]);git(repo,['push','-u','origin','main']);writeFileSync(join(repo,'file.txt'),'staged amendment\n');git(repo,['add','file.txt']);writeFileSync(join(repo,'file.txt'),'unstaged private edit\n');
 await connectRealCore(page,join(folder,'amend-referenced.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.locator('.working-row').click();const panel=page.getByRole('complementary',{name:'Working changes',exact:true});await panel.getByRole('checkbox',{name:'Amend last commit',exact:true}).check();await expect(panel.getByLabel('Summary',{exact:true})).toHaveValue('Original shared');await panel.getByRole('button',{name:'Review amend',exact:true}).click();await expect(panel).toContainText('refs/remotes/origin/main');await expect(panel.getByRole('button',{name:'Amend reviewed commit',exact:true})).toBeDisabled();await panel.getByRole('checkbox',{name:'I understand this rewrites referenced history.',exact:true}).check();await expect(panel.getByRole('button',{name:'Amend reviewed commit',exact:true})).toBeEnabled();await expect(panel.getByRole('button',{name:'Amend reviewed commit',exact:true})).toBeInViewport({ratio:1});await page.screenshot({path:testInfo.outputPath('amend-referenced-review.png')});await page.setViewportSize({width:780,height:560});await expect(panel.getByRole('button',{name:'Amend reviewed commit',exact:true})).toBeInViewport({ratio:1});await page.screenshot({path:testInfo.outputPath('amend-referenced-compact.png')});await panel.getByRole('button',{name:'Amend reviewed commit',exact:true}).click();await expect(panel).toContainText('Last commit amended; original retained for recovery');expect(git(repo,['show','HEAD:file.txt'])).toBe('staged amendment');expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('unstaged private edit\n');expect(git(bare,['rev-parse','main'])).toBe(old);expect(git(repo,['rev-parse','refs/remotes/origin/main'])).toBe(old);
});



test('Copy commit link directly uses global host settings and the exact historical SHA',async({page,context})=>{
 await context.grantPermissions(['clipboard-read','clipboard-write']);const repo=join(folder,'commit-links');mkdirSync(repo);git(repo,['init','-b','main']);git(repo,['commit','--allow-empty','-m','Link original']);const old=git(repo,['rev-parse','HEAD']);git(repo,['commit','--allow-empty','-m','Link latest']);const head=git(repo,['rev-parse','HEAD']);git(repo,['remote','add','origin','git@gitlab.com:team/sub/project.git']);
 await connectRealCore(page,join(folder,'commit-links.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.locator(`#commit-${old}`).click();await page.getByRole('button',{name:'Copy commit link',exact:true}).click();await expect(page.getByRole('button',{name:'Commit link copied',exact:true})).toBeVisible();expect(await page.evaluate(()=>navigator.clipboard.readText())).toBe(`https://gitlab.com/team/sub/project/-/commit/${old}`);
 git(repo,['remote','add','upstream','git@github.com:upstream/project.git']);git(repo,['update-ref','refs/remotes/upstream/main',head]);git(repo,['config','branch.main.remote','upstream']);git(repo,['config','branch.main.merge','refs/heads/main']);
 await page.locator(`#commit-${head}`).click();await page.getByRole('button',{name:'Copy commit link',exact:true}).click();await expect(page.getByRole('button',{name:'Commit link copied',exact:true})).toBeVisible();expect(await page.evaluate(()=>navigator.clipboard.readText())).toBe(`https://github.com/upstream/project/commit/${head}`);await expect(page.getByLabel('Link remote',{exact:true})).toHaveCount(0);
 git(repo,['remote','set-url','upstream','git@git.example.com:group/nested/project.git']);
 await page.evaluate(()=>{localStorage.setItem('gitnova.connections.v1',JSON.stringify([{id:'host',label:'Team',provider:'gitlab',origin:'https://git.example.com',enabled:false}]));localStorage.setItem('gitnova.commitLink.legacy.upstream',JSON.stringify({provider:'github',origin:'https://wrong.example.com'}));});
 await page.locator(`#commit-${old}`).click();await page.getByRole('button',{name:'Copy commit link',exact:true}).click();await expect(page.getByRole('button',{name:'Commit link copied',exact:true})).toBeVisible();expect(await page.evaluate(()=>navigator.clipboard.readText())).toBe(`https://git.example.com/group/nested/project/-/commit/${old}`);
 expect(git(repo,['rev-parse','HEAD'])).toBe(head);expect(git(repo,['status','--porcelain'])).toBe('');
});

test('FAQ is searchable in existing Settings in English and Thai',async({page},testInfo)=>{
 await connectRealCore(page,join(folder,'faq.json'));await page.goto('/');await page.getByRole('button',{name:'Settings',exact:true}).click();const dialog=page.locator('dialog.settings-dialog');
 await expect(dialog.getByRole('tab',{name:'General',exact:true})).toHaveAttribute('aria-selected','true');await expect(dialog.getByRole('searchbox')).toHaveCount(0);
 await dialog.getByRole('tab',{name:'General',exact:true}).focus();await page.keyboard.press('End');await expect(dialog.getByRole('tab',{name:'FAQ',exact:true})).toBeFocused();await expect(dialog.getByRole('tab',{name:'FAQ',exact:true})).toHaveAttribute('aria-selected','true');
 await dialog.getByRole('searchbox',{name:'Search the guide…'}).fill('submodule');await dialog.getByText('What is a submodule?',{exact:true}).click();await expect(dialog.getByRole('tabpanel',{name:'FAQ',exact:true})).toContainText('Each parent branch can record a different commit.');
 await dialog.getByRole('tab',{name:'General',exact:true}).click();await dialog.getByLabel('Language',{exact:true}).selectOption('th');await dialog.getByRole('tab',{name:'FAQ',exact:true}).click();await expect(dialog.getByRole('searchbox')).toHaveValue('submodule');await dialog.getByRole('searchbox').fill('เชอร์รี่ไม่มี');await expect(dialog.getByRole('status')).toContainText('ไม่พบหัวข้อ');await dialog.getByRole('searchbox').fill('cherry-pick');await expect(dialog.getByText('Cherry-pick คืออะไร ทำไมต้องเลือก parent?',{exact:true})).toBeVisible();
 await page.screenshot({path:testInfo.outputPath('faq-tab-thai.png')});await page.setViewportSize({width:390,height:640});await expect(dialog.getByRole('tab',{name:'FAQ',exact:true})).toBeInViewport();await page.screenshot({path:testInfo.outputPath('faq-tab-compact.png')});await dialog.getByRole('tab',{name:'FAQ',exact:true}).focus();await page.keyboard.press('Escape');await expect(dialog).not.toBeVisible();await expect(page.locator('.settings-trigger')).toBeFocused();
 await page.keyboard.press('Control+,');await expect(dialog.getByRole('tab',{name:'ทั่วไป',exact:true})).toHaveAttribute('aria-selected','true');
});



function mergeSubmoduleFixture(name:string,incomingPointer=false){
 const repo=join(folder,name),childSource=join(folder,`${name}-child`);mkdirSync(repo);mkdirSync(childSource);git(childSource,['init','-b','main']);const pointers:string[]=[];
 for(const value of ['base','next','current']){writeFileSync(join(childSource,'child.txt'),`${value}\n`);git(childSource,['add','.']);git(childSource,['commit','-m',value]);pointers.push(git(childSource,['rev-parse','HEAD']));}
 git(repo,['init','-b','release']);git(repo,['-c','protocol.file.allow=always','submodule','add',childSource,'_dags']);const child=join(repo,'_dags');git(child,['checkout','--detach',pointers[0]]);writeFileSync(join(repo,'base.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Base child pointer']);
 git(repo,['switch','-c','feature']);if(incomingPointer){git(child,['checkout','--detach',pointers[1]]);git(repo,['add','_dags']);}writeFileSync(join(repo,'feature.txt'),'incoming feature\n');git(repo,['add','feature.txt']);git(repo,['commit','-m','Feature for release']);const source=git(repo,['rev-parse','HEAD']);git(repo,['-c','submodule.recurse=false','switch','release']);git(child,['checkout','--detach',incomingPointer?pointers[0]:pointers[2]]);if(!incomingPointer){git(repo,['add','_dags']);git(repo,['commit','-m','Keep current child']);}
 return {repo,child,source,pointers,original:git(repo,['rev-parse','HEAD'])};
}

test('merge preview keeps the current submodule pointer and merges feature files without touching the child',async({page},testInfo)=>{
 test.setTimeout(150000);const f=mergeSubmoduleFixture('merge-keep-child');const indexPath=git(f.child,['rev-parse','--path-format=absolute','--git-path','index']);const index=readFileSync(indexPath);const childRefs=git(f.child,['show-ref']);await connectRealCore(page,join(folder,'merge-keep-child.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(f.repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.locator(`#commit-${f.source}`).click({button:'right'});await page.getByRole('menuitem',{name:'Merge into release…',exact:true}).click();const review=page.locator('.merge-start-review');await expect(review).toContainText('Keep current pointer');await expect(review.locator('.merge-submodule-evidence')).toContainText('_dags');await expect(review.locator('.merge-submodule-evidence')).toContainText(f.pointers[2].slice(0,12));await expect(review.locator('.merge-submodule-evidence')).toContainText(f.pointers[0].slice(0,12));await expect(review.getByRole('button',{name:'Start merge',exact:true})).toBeEnabled();await page.screenshot({path:testInfo.outputPath('merge-keeps-current-submodule.png')});expect(git(f.repo,['rev-parse','HEAD'])).toBe(f.original);expect(git(f.child,['rev-parse','HEAD'])).toBe(f.pointers[2]);
 await review.getByRole('button',{name:'Start merge',exact:true}).click();const inspector=page.getByLabel('Merge working changes',{exact:true});await expect(inspector).toContainText('Review merge result',{timeout:45000});await page.getByLabel('Merge message',{exact:true}).fill('Merge feature, keep current submodule');await inspector.getByRole('button',{name:'Review merge commit',exact:true}).click();await inspector.getByRole('button',{name:'Finish merge',exact:true}).click();await expect(page.locator('.working-row')).toContainText('Your working tree is clean',{timeout:45000});expect(git(f.repo,['show','-s','--format=%P','HEAD'])).toBe(`${f.original} ${f.source}`);expect(git(f.repo,['rev-parse','HEAD:_dags'])).toBe(f.pointers[2]);expect(git(f.child,['rev-parse','HEAD'])).toBe(f.pointers[2]);expect(readFileSync(indexPath)).toEqual(index);expect(git(f.child,['show-ref'])).toBe(childRefs);expect(readFileSync(join(f.repo,'feature.txt'),'utf8')).toBe('incoming feature\n');
});

test('merge preview names actual submodule changes and does not replace already-included history with a pointer warning',async({page},testInfo)=>{
 test.setTimeout(120000);const f=mergeSubmoduleFixture('merge-pointer-block',true);await connectRealCore(page,join(folder,'merge-pointer-block.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(f.repo);await page.getByRole('button',{name:'Open',exact:true}).click();const open=async()=>{await page.locator(`#commit-${f.source}`).click({button:'right'});await page.getByRole('menuitem',{name:'Merge into release…',exact:true}).click();};await open();const review=page.locator('.merge-start-review');await expect(review).toContainText('The predicted merge changes submodule pointers');await expect(review.locator('.merge-submodule-evidence')).toContainText('_dags');await expect(review.locator('.merge-submodule-evidence')).toContainText(f.pointers[0].slice(0,12));await expect(review.locator('.merge-submodule-evidence')).toContainText(f.pointers[1].slice(0,12));await expect(review.getByRole('button',{name:'Start merge',exact:true})).toBeDisabled();await page.screenshot({path:testInfo.outputPath('merge-submodule-result-blocked.png')});expect(git(f.child,['rev-parse','HEAD'])).toBe(f.pointers[0]);
 await page.keyboard.press('Escape');git(f.repo,['-c','submodule.recurse=false','merge','--no-ff','feature','-m','Externally included feature']);git(f.child,['checkout','--detach',f.pointers[2]]);git(f.repo,['add','_dags']);git(f.repo,['commit','-m','Keep current child after merge']);const included=git(f.repo,['rev-parse','HEAD']);await page.getByRole('button',{name:'Refresh',exact:true}).click();await expect(page.locator(`#commit-${included}`)).toBeVisible();await open();await expect(review).toContainText('The selected history is already included in this branch.');await expect(review.getByRole('button',{name:'Already included',exact:true})).toBeDisabled();await expect(review.locator('.merge-submodule-evidence')).toHaveCount(0);await expect(review).not.toContainText('pointers/layout');expect(git(f.repo,['rev-parse','HEAD'])).toBe(included);expect(git(f.child,['rev-parse','HEAD'])).toBe(f.pointers[2]);
});


test('Settings keeps global language and connections independent of repository selection and drafts',async({page},testInfo)=>{
 await connectRealCore(page,join(folder,'settings-ui.json'));await page.goto('/');
 const trigger=page.getByRole('button',{name:'Settings',exact:true});await trigger.click();const settings=page.locator('.settings-dialog');await expect(settings).not.toContainText('Connect once per company or Git host.');await settings.getByRole('tab',{name:'Connections',exact:true}).click();await expect(settings).toContainText('Connect once per company or Git host.');await settings.getByRole('tab',{name:'General',exact:true}).click();
 await page.keyboard.press('Escape');await expect(settings).toBeHidden();await expect(trigger).toBeFocused();
 await page.getByLabel('Add an existing repository').fill(repository);await page.getByRole('button',{name:'Open',exact:true}).click();const head=git(repository,['rev-parse','HEAD']);
 await page.locator(`#commit-${head}`).click();await expect(page.locator('.commit-inspector .pipeline-status')).toHaveCount(0);await expect(page.locator('.commit-inspector .jenkins-status')).toHaveCount(0);
 await page.locator('.working-row').click();await page.getByLabel('Summary',{exact:true}).fill('Keep settings draft');
 await page.keyboard.press('Control+,');await expect(settings).toBeVisible();await expect(settings).toContainText('Connections');await expect(settings.locator('.settings-scope')).toHaveCount(0);await expect(settings).not.toContainText(repository);await expect(settings).not.toContainText(head.slice(0,8));
 await settings.getByLabel('Language',{exact:true}).selectOption('th');await expect(page.locator('html')).toHaveAttribute('lang','th');await expect(settings).toBeVisible();await page.screenshot({path:testInfo.outputPath('central-settings-thai.png')});
 await page.keyboard.press('Escape');await expect(page.locator('.settings-dialog')).toBeHidden();await expect(page.getByLabel('สรุป',{exact:true})).toHaveValue('Keep settings draft');
 await page.keyboard.press('Control+,');await page.getByLabel('ภาษา',{exact:true}).selectOption('en');await page.keyboard.press('Escape');await expect(trigger).toBeFocused();await page.locator(`#commit-${head}`).click();await expect(page.locator(`#commit-${head}`)).toHaveAttribute('aria-pressed','true');
 await page.keyboard.press('Control+o');await expect(page.locator('#workspace-picker')).toBeVisible();await expect(page.locator('#workspace-picker').getByLabel('Language',{exact:true})).toHaveCount(0);await page.keyboard.press('Escape');
 await page.locator(`#commit-${head}`).click({button:'right'});await page.getByRole('menuitem',{name:'Create branch here…',exact:true}).click();await page.getByLabel('New branch name',{exact:true}).fill('feature/settings-draft');await page.keyboard.press('Control+,');await page.getByLabel('Language',{exact:true}).selectOption('th');await page.keyboard.press('Escape');await expect(page.locator('#graph-ref-name')).toHaveValue('feature/settings-draft');await page.keyboard.press('Escape');
 expect(git(repository,['rev-parse','HEAD'])).toBe(head);expect(git(repository,['status','--porcelain'])).toContain('pending.txt');
});

test('global company connections pair GitLab or GitHub with Jenkins without opening a repository',async({page},testInfo)=>{
 await connectRealCore(page,join(folder,'global-settings.json'));const hosts=new Map<string,string>(),jenkins=new Map<string,string>();const commands:{command:string;args:unknown}[]=[];
 await page.exposeBinding('globalAccounts',async(_source,command:string,args:{profile?:{provider:string;origin:string};controller?:string;username?:string})=>{
  commands.push({command,args});if(command==='host_account'||command==='connect_host'){
   const p=args.profile!;if(command==='connect_host')hosts.set(p.origin,p.provider==='gitlab'?'alice-a':'bob-b');
   return {selection:{remote:'',branch:'',oid:'',provider:p.provider,origin:p.origin},provider:p.provider,origin:new URL(p.origin).href.replace(/\/+$/,''),project:'',account:hosts.get(p.origin)??null};
  }
  if(command==='jenkins_account')return jenkins.get(args.controller!)??null;
  if(command==='connect_jenkins_account'){jenkins.set(args.controller!,args.username!);return args.username;}
  throw new Error(`Unexpected account command ${command}`);
 });
 await page.addInitScript(()=>{const w=window as unknown as {__TAURI_INTERNALS__:{invoke:(c:string,a:unknown)=>Promise<unknown>};globalAccounts:(c:string,a:unknown)=>Promise<unknown>};const original=w.__TAURI_INTERNALS__.invoke;w.__TAURI_INTERNALS__.invoke=(c,a)=>['host_account','connect_host','jenkins_account','connect_jenkins_account'].includes(c)?w.globalAccounts(c,a):original(c,a);});
 await page.goto('/');await page.getByRole('button',{name:'Settings',exact:true}).click();const settings=page.locator('.settings-dialog');await settings.getByRole('tab',{name:'Connections',exact:true}).click();
 for(const [label,provider,host,controller,user] of [['Company A','gitlab','https://git.a.example','https://ci.a.example','jenkins-a'],['Company B','github','https://git.b.example','https://ci.b.example','jenkins-b']]){
  await settings.getByRole('button',{name:'Add connection',exact:true}).click();await settings.getByLabel('Company or connection name').fill(label);await settings.getByLabel('Git provider',{exact:true}).selectOption(provider);await settings.getByLabel('Git host HTTPS address').fill(host);
  await settings.locator('.connection-add').getByRole('button',{name:provider==='gitlab'?'Add host only':'Connect with token…',exact:true}).click();
  const card=settings.getByRole('article',{name:label,exact:true});await expect(card).toBeVisible();if(provider==='gitlab')await card.getByRole('button',{name:'Connect with token…',exact:true}).click();await expect(card).toContainText(provider==='gitlab'?'alice-a':'bob-b');
  await card.getByRole('button',{name:'Connect Jenkins…',exact:true}).click();await card.getByLabel('Jenkins controller URL').fill(controller);await card.getByLabel('Jenkins username').fill(user);await card.getByRole('button',{name:'Connect Jenkins account…',exact:true}).click();await expect(card).toContainText(user);
 }
 await expect(settings.locator('.settings-scope')).toHaveCount(0);expect(JSON.stringify(commands)).not.toContain('membershipId');expect(JSON.stringify(commands)).not.toContain('jobUrl');expect(JSON.stringify(commands)).not.toContain('oid');
 expect(commands.filter(entry=>entry.command==='host_account')).toHaveLength(1);
 expect(commands.filter(entry=>entry.command==='connect_host')).toHaveLength(2);
 const stored=await page.evaluate(()=>JSON.parse(localStorage.getItem('gitnova.connections.v1')!));expect(stored).toHaveLength(2);
 expect(Object.keys(stored[0]).sort()).toEqual(['enabled','id','jenkins','label','origin','provider']);expect(stored[0].jenkins.controller).toBe('https://ci.a.example');expect(stored[1].jenkins.controller).toBe('https://ci.b.example');
 await page.screenshot({path:testInfo.outputPath('global-company-connections.png')});await page.keyboard.press('Escape');await page.reload();await page.getByRole('button',{name:'Settings',exact:true}).click();await settings.getByRole('tab',{name:'Connections',exact:true}).click();await expect(settings.getByRole('article',{name:'Company A',exact:true})).toContainText('alice-a');await expect(settings.getByRole('article',{name:'Company B',exact:true})).toContainText('jenkins-b');
 await settings.getByRole('button',{name:'Remove connection Company A',exact:true}).click();await settings.getByRole('button',{name:'Remove connection',exact:true}).click();await settings.getByRole('tab',{name:'Connections',exact:true}).click();await expect(settings.getByRole('article',{name:'Company A',exact:true})).toHaveCount(0);await expect(settings.getByRole('article',{name:'Company B',exact:true})).toBeVisible();expect(hosts.has('https://git.a.example')).toBe(true);
});

test('global CI follows real fetch hosts across repositories, ignores late results and pauses while hidden',async({page},testInfo)=>{
 const repos:string[]=[],oids:string[]=[];for(const [name,url] of [['global-a-one','git@git.a.example:group/one.git'],['global-a-two','ssh://git@git.a.example/group/two.git'],['global-b','https://git.b.example/org/project.git']]){const repo=join(folder,name);mkdirSync(repo);git(repo,['init','-b','main']);git(repo,['commit','--allow-empty','-m',name]);git(repo,['remote','add','origin',url]);repos.push(repo);oids.push(git(repo,['rev-parse','HEAD']));}
 await connectRealCore(page,join(folder,'global-ci-graph.json'));const queries:{origin:string;provider:string;oid:string}[]=[];let running=true,release:(()=>void)|undefined;
 await page.exposeBinding('globalCi',async(_source,args:{selection:{origin:string;provider:string;oid:string}})=>{const s=args.selection;queries.push(s);if(s.oid===oids[1])await new Promise<void>(r=>{release=r;});return {oid:s.oid,origin:s.origin,project:s.provider==='gitlab'?'group/project':'org/project',checkedAt:Math.floor(Date.now()/1000),partial:false,runs:[{id:s.provider==='gitlab'?'40778':s.oid,sha:s.oid,reference:'main',source:s.provider==='gitlab'?'gitlab_pipeline':'provider',status:s.provider==='github'?'failed':running?'running':'success',url:s.provider==='gitlab'?`${s.origin}/group/project/-/pipelines/40778`:`${s.origin}/project/commit/${s.oid}`,jobs:[],jobsPartial:false},...(s.provider==='github'?[{id:'99',displayNumber:1,name:'CI',sha:s.oid,reference:'main',source:'github_actions',status:'failed',url:`${s.origin}/org/project/actions/runs/99`,jobs:[],jobsPartial:false}]:[])]};});
 await page.addInitScript(()=>{localStorage.setItem('gitnova.connections.v1',JSON.stringify([{id:'a',label:'Company A',provider:'gitlab',origin:'https://git.a.example',enabled:true},{id:'b',label:'Company B',provider:'github',origin:'https://git.b.example',enabled:true}]));const w=window as unknown as {__TAURI_INTERNALS__:{invoke:(c:string,a:unknown)=>Promise<unknown>};globalCi:(a:unknown)=>Promise<unknown>};const original=w.__TAURI_INTERNALS__.invoke;w.__TAURI_INTERNALS__.invoke=(c,a)=>c==='ci_summary'?w.globalCi(a):c==='pipelines'?Promise.resolve({oid:(a as {selection:{oid:string}}).selection.oid,origin:(a as {selection:{origin:string}}).selection.origin,project:'group/project',runs:[],partial:false,checkedAt:Date.now()/1000}):original(c,a);});
 await page.clock.install();await page.goto('/');const open=async(repo:string,first=false)=>{if(!first)await page.keyboard.press('Control+o');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();};await open(repos[0],true);await page.clock.fastForward(1000);await expect(page.locator(`#commit-${oids[0]} .commit-ci`)).toContainText('Running · #40778');expect(queries[0].origin).toBe('https://git.a.example');
 await page.evaluate(()=>{const w=window as unknown as {__TAURI_INTERNALS__:{invoke:(c:string,a:unknown)=>Promise<unknown>};openedPipeline:unknown};const invoke=w.__TAURI_INTERNALS__.invoke;w.__TAURI_INTERNALS__.invoke=(c,a)=>{if(c==='open_ci_url'){w.openedPipeline=a;return Promise.resolve();}return invoke(c,a);};});
 const pipelineLink=page.locator(`#commit-${oids[0]} .commit-ci a`);await expect(pipelineLink).toHaveAttribute('href','https://git.a.example/group/project/-/pipelines/40778');await pipelineLink.click();await expect(page.locator('.graph-actions')).toHaveCount(0);expect(await page.evaluate(()=>(window as unknown as {openedPipeline:unknown}).openedPipeline)).toEqual({url:'https://git.a.example/group/project/-/pipelines/40778'});
 await page.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,get:()=>true});document.dispatchEvent(new Event('visibilitychange'));});const count=queries.length;await page.clock.fastForward(65000);expect(queries.length).toBe(count);running=false;await page.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,get:()=>false});document.dispatchEvent(new Event('visibilitychange'));});await page.clock.fastForward(1500);await expect(page.locator(`#commit-${oids[0]} .commit-ci`)).toContainText('Passed · #40778');
 await expect(page.locator(`#commit-${oids[0]} .commit-ci`)).toHaveAttribute('title',/Pipeline #40778 · Passed · main/);
 await pipelineLink.focus();await page.keyboard.press('Enter');await expect(page.locator('.graph-actions')).toHaveCount(0);
 await page.evaluate(()=>{const w=window as unknown as {__TAURI_INTERNALS__:{invoke:(c:string,a:unknown)=>Promise<unknown>};openedPipeline:unknown};const invoke=w.__TAURI_INTERNALS__.invoke;w.__TAURI_INTERNALS__.invoke=(c,a)=>{if(c==='open_ci_url'){w.openedPipeline=a;return Promise.resolve();}return invoke(c,a);};});
 await page.locator(`#commit-${oids[0]}`).focus();await page.keyboard.press('Shift+F10');await page.getByRole('menuitem',{name:'Open pipeline #40778',exact:true}).click();
 expect(await page.evaluate(()=>(window as unknown as {openedPipeline:unknown}).openedPipeline)).toEqual({url:'https://git.a.example/group/project/-/pipelines/40778'});
 await page.screenshot({path:testInfo.outputPath('gitlab-passed-pipeline-column.png')});
 await open(repos[1]);await page.clock.fastForward(1000);await expect.poll(()=>!!release).toBe(true);await open(repos[2]);await page.clock.fastForward(1000);release!();await expect(page.locator(`#commit-${oids[2]} .commit-ci`)).toContainText('Failed · #1');expect(queries.at(-1)?.provider).toBe('github');expect(queries.at(-1)?.origin).toBe('https://git.b.example');await expect(page.locator(`#commit-${oids[1]}`)).toHaveCount(0);await expect(page.locator(`#commit-${oids[2]} .commit-ci`)).toHaveAttribute('title',/CI #1 · Failed · main/);await page.locator(`#commit-${oids[2]}`).focus();await page.keyboard.press('Shift+F10');await page.getByRole('menuitem',{name:'Open workflow #1 · CI',exact:true}).click();expect(await page.evaluate(()=>(window as unknown as {openedPipeline:unknown}).openedPipeline)).toEqual({url:'https://git.b.example/org/project/actions/runs/99'});await page.locator(`#commit-${oids[2]} .commit-ci a`).click();expect(await page.evaluate(()=>(window as unknown as {openedPipeline:unknown}).openedPipeline)).toEqual({url:'https://git.b.example/org/project/actions/runs/99'});await expect(page.locator('.graph-actions')).toHaveCount(0);await page.screenshot({path:testInfo.outputPath('global-ci-github-column.png')});
 for(let i=0;i<repos.length;i++){expect(git(repos[i],['rev-parse','HEAD'])).toBe(oids[i]);expect(git(repos[i],['status','--porcelain'])).toBe('');}
});

test('a branch switch refreshes working state and graph once after the write',async({page})=>{
 const repo=join(folder,'switch-refresh-count');mkdirSync(repo);git(repo,['init','-b','main']);writeFileSync(join(repo,'file.txt'),'main\n');git(repo,['add','.']);git(repo,['commit','-m','main']);git(repo,['switch','-c','feature']);writeFileSync(join(repo,'file.txt'),'feature\n');git(repo,['commit','-am','feature']);git(repo,['switch','main']);
 await connectRealCore(page,join(folder,'switch-refresh-count.json'));
 await page.addInitScript(()=>{const w=window as unknown as {__TAURI_INTERNALS__:{invoke:(c:string,a:unknown)=>Promise<unknown>};refreshCalls:string[];pendingSnapshot:number;snapshotCompleted:number};w.refreshCalls=[];w.pendingSnapshot=0;w.snapshotCompleted=0;const original=w.__TAURI_INTERNALS__.invoke;w.__TAURI_INTERNALS__.invoke=async(c,a)=>{w.refreshCalls.push(c);if(c==='repository_snapshot')w.pendingSnapshot++;try{return await original(c,a);}finally{if(c==='repository_snapshot'){w.pendingSnapshot--;w.snapshotCompleted++;}}};});
 await page.clock.install();await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();const switcher=page.getByRole('button',{name:'Switch branch',exact:true});await expect(switcher).toContainText('main');await expect.poll(()=>page.evaluate(()=>(window as unknown as {snapshotCompleted:number}).snapshotCompleted)).toBeGreaterThan(0);
 await switcher.click();await page.getByRole('button',{name:'Select branch feature',exact:true}).click();await expect(page.getByRole('button',{name:'Switch to feature',exact:true})).toBeEnabled();await page.clock.pauseAt(new Date(await page.evaluate(()=>Date.now())+1000));await expect.poll(()=>page.evaluate(()=>(window as unknown as {pendingSnapshot:number}).pendingSnapshot)).toBe(0);await page.evaluate(()=>(window as unknown as {refreshCalls:string[]}).refreshCalls=[]);await page.getByRole('button',{name:'Switch to feature',exact:true}).click();await expect(page.locator('.branch-preview')).toHaveCount(0);await expect(switcher).toContainText('feature');const calls=await page.evaluate(()=>(window as unknown as {refreshCalls:string[]}).refreshCalls);
 expect(calls.filter(c=>c==='repository_snapshot')).toHaveLength(1);expect(calls.filter(c=>c==='graph_page')).toHaveLength(1);expect(git(repo,['branch','--show-current'])).toBe('feature');expect(git(repo,['status','--porcelain'])).toBe('');
});

test('merge cherry-pick keeps unrelated clean submodule checkout and makes the parent baseline explicit', async ({page}, testInfo) => {
  test.setTimeout(180000);
  const f = mergeSubmoduleFixture('pick-preserved-child', true);
  git(f.repo, ['switch', '-c', 'main']);
  git(f.repo, ['switch', 'feature']); git(f.repo, ['switch', '-c', 'source-base']);
  git(f.repo, ['merge', '--no-ff', 'release', '-m', 'Include release base']);
  git(f.repo, ['switch', '-c', 'sql-feature']);
  writeFileSync(join(f.repo, 'query.sql'), 'select 1;\n'); git(f.repo, ['add', 'query.sql']); git(f.repo, ['commit', '-m', 'SQL-only addition']);
  git(f.repo, ['switch', 'source-base']); git(f.repo, ['merge', '--no-ff', 'sql-feature', '-m', 'Selected SQL merge']);
  const source = git(f.repo, ['rev-parse', 'HEAD']), baseline = git(f.repo, ['rev-parse', 'HEAD^1']);
  git(f.repo, ['-c', 'submodule.recurse=false', 'switch', 'main']);
  git(f.child, ['checkout', '--detach', f.pointers[1]]);
  const indexPath = git(f.child, ['rev-parse', '--path-format=absolute', '--git-path', 'index']);
  const bytes = readFileSync(indexPath), refs = git(f.child, ['show-ref']);
  await connectRealCore(page, join(folder, 'pick-preserved-child.json')); await page.goto('/');
  await page.getByLabel('Add an existing repository').fill(f.repo); await page.getByRole('button', {name:'Open',exact:true}).click();
  await page.locator(`#commit-${source}`).click({button:'right'});
  await page.getByRole('menuitem', {name:'Cherry-pick onto main…',exact:true}).click();
  const review = page.locator('.merge-start-review'), start = review.getByRole('button',{name:'Start cherry-pick',exact:true});
  await expect(review).toContainText('Select the mainline parent'); await expect(start).toBeDisabled();
  await review.getByLabel('Mainline parent · change baseline',{exact:true}).selectOption('1');
  await expect(start).toBeEnabled({timeout:45000});
  await expect(review).toContainText(`${baseline.slice(0,12)} → ${source.slice(0,12)}`);
  await expect(review).toContainText('Keep existing submodule checkouts');
  await expect(review).toContainText('query.sql');
  await review.getByLabel('Mainline parent · change baseline',{exact:true}).selectOption('');
  await expect(start).toBeDisabled();
  await review.getByLabel('Mainline parent · change baseline',{exact:true}).selectOption('1');
  await expect(start).toBeEnabled({timeout:45000});
  await page.screenshot({path:testInfo.outputPath('cherry-pick-preserved-submodule.png')});
  await start.click(); const inspector = page.getByLabel('Cherry-pick working changes',{exact:true}); await expect(inspector).toBeVisible({timeout:45000});
  await inspector.getByRole('button',{name:'Review cherry-pick commit',exact:true}).click();
  await inspector.getByRole('button',{name:'Finish cherry-pick',exact:true}).click();
  await expect(inspector).toHaveCount(0,{timeout:45000});
  expect(git(f.repo,['show','-s','--format=%P','HEAD'])).toBe(f.original);
  expect(git(f.repo,['rev-parse','HEAD:_dags'])).toBe(f.pointers[0]);
  expect(git(f.child,['rev-parse','HEAD'])).toBe(f.pointers[1]);
  expect(readFileSync(indexPath)).toEqual(bytes); expect(git(f.child,['show-ref'])).toBe(refs);
  expect(readFileSync(join(f.repo,'query.sql'),'utf8')).toBe('select 1;\n');
  expect(existsSync(join(f.repo,'feature.txt'))).toBe(false);
});

function mergeCleanupFixture(name: string) {
  const repo=join(folder,name);mkdirSync(repo);git(repo,['init','-b','main']);
  writeFileSync(join(repo,'base.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Cleanup base']);
  git(repo,['switch','-c','source']);writeFileSync(join(repo,'source.txt'),'source\n');git(repo,['add','.']);git(repo,['commit','-m','Cleanup source']);const source=git(repo,['rev-parse','HEAD']);
  git(repo,['update-ref','refs/remotes/origin/source',source]);git(repo,['switch','main']);
  writeFileSync(join(repo,'main.txt'),'main\n');git(repo,['add','.']);git(repo,['commit','-m','Destination work']);
  return {repo,source,original:git(repo,['rev-parse','HEAD'])};
}
test('merge checkbox opts into local source deletion only after reviewed finish',async({page},testInfo)=>{
  test.setTimeout(150000);const f=mergeCleanupFixture('cleanup-ui');await connectRealCore(page,join(folder,'cleanup-ui.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(f.repo);await page.getByRole('button',{name:'Open',exact:true}).click();
  await page.locator(`#commit-${f.source}`).click({button:'right'});await page.getByRole('menuitem',{name:'Merge into main…',exact:true}).click();
  const review=page.locator('.merge-start-review'),choice=review.getByRole('checkbox',{name:'Delete local source branch after merge: source',exact:true});await expect(choice).not.toBeChecked();await choice.check();await expect(review.getByRole('button',{name:'Start merge',exact:true})).toBeEnabled({timeout:45000});
  await page.screenshot({path:testInfo.outputPath('merge-delete-source-choice.png')});await review.getByRole('button',{name:'Start merge',exact:true}).click();const inspector=page.getByLabel('Merge working changes',{exact:true});await expect(inspector).toBeVisible({timeout:45000});expect(git(f.repo,['rev-parse','source'])).toBe(f.source);
  await inspector.getByRole('button',{name:'Review merge commit',exact:true}).click();await expect(inspector).toContainText('After this merge succeeds, delete local branch source. Remote branches stay unchanged.');await inspector.getByRole('button',{name:'Finish merge',exact:true}).click();await expect(inspector).toHaveCount(0,{timeout:45000});
  expect(git(f.repo,['for-each-ref','--format=%(refname)','refs/heads/source'])).toBe('');expect(git(f.repo,['rev-parse','refs/remotes/origin/source'])).toBe(f.source);expect(git(f.repo,['show','-s','--format=%P','HEAD'])).toBe(`${f.original} ${f.source}`);
});
test('merge cleanup preserves a moved source branch and shows a separate warning after merge success',async({page},testInfo)=>{
  test.setTimeout(150000);const f=mergeCleanupFixture('cleanup-moved-ui');await connectRealCore(page,join(folder,'cleanup-moved-ui.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(f.repo);await page.getByRole('button',{name:'Open',exact:true}).click();
  await page.locator(`#commit-${f.source}`).click({button:'right'});await page.getByRole('menuitem',{name:'Merge into main…',exact:true}).click();const review=page.locator('.merge-start-review');await review.getByRole('checkbox',{name:'Delete local source branch after merge: source',exact:true}).check();await expect(review.getByRole('button',{name:'Start merge',exact:true})).toBeEnabled({timeout:45000});await review.getByRole('button',{name:'Start merge',exact:true}).click();
  const inspector=page.getByLabel('Merge working changes',{exact:true});await expect(inspector).toBeVisible({timeout:45000});const newer=git(f.repo,['commit-tree',`${f.source}^{tree}`,'-p',f.source,'-m','Unmerged new source commit']);git(f.repo,['update-ref','refs/heads/source',newer,f.source]);
  await inspector.getByRole('button',{name:'Review merge commit',exact:true}).click();await inspector.getByRole('button',{name:'Finish merge',exact:true}).click();await expect(inspector).toHaveCount(0,{timeout:45000});await expect(page.getByText('Merge succeeded. Inspect cleanup of source:',{exact:false})).toBeVisible();await page.screenshot({path:testInfo.outputPath('merge-success-source-kept.png')});expect(git(f.repo,['rev-parse','source'])).toBe(newer);expect(git(f.repo,['show','-s','--format=%P','HEAD'])).toBe(`${f.original} ${f.source}`);
});

test('first project publishes 383 files through Stage all, bounded commit review and Push remote setup',async({page},testInfo)=>{
 test.setTimeout(180000);const repo=join(folder,'first-publication'),bare=join(folder,'first-publication.git');mkdirSync(repo);mkdirSync(bare);git(repo,['init','-b','main']);git(bare,['init','--bare']);
 for(const [key,value] of [['user.name','GitNova Fixture'],['user.email','fixture@example.invalid'],['commit.gpgsign','false'],['core.hooksPath','.git/hooks'],['core.attributesFile','.git/no-attributes']])git(repo,['config',key,value]);
 mkdirSync(join(repo,'src'));writeFileSync(join(repo,'.gitignore'),'ignored.txt\n');writeFileSync(join(repo,'ignored.txt'),'not published\n');
 for(let i=0;i<382;i++)writeFileSync(join(repo,'src',`module-${String(i).padStart(3,'0')}.txt`),`module ${i}\n${'fixture line\n'.repeat(600)}`);
 await connectRealCore(page,join(folder,'first-publication-state.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();
 await page.locator('.working-row').click();const working=page.getByLabel('Working changes',{exact:true});await expect(working).toContainText('383 changed files');await expect(working.getByRole('button',{name:'Stage all changes…',exact:true})).toBeVisible();await page.screenshot({path:testInfo.outputPath('stage-all-visible-in-heading.png')});
 const filterFiles=working.getByLabel('Filter working files');
 await filterFiles.fill('MODULE-381.TXT');
 await expect(working.locator('.file-path-filter')).toContainText('1 / 383');
 await expect(working.locator('.file-path-filter')).toContainText('Bulk reviews include hidden files.');
 await working.getByRole('button',{name:'Stage all changes…',exact:true}).click();const staging=working.getByLabel('Review Stage all',{exact:true});await expect(staging).toContainText('383 files will be staged.');expect(existsSync(join(repo,'.git/index'))).toBe(false);await page.screenshot({path:testInfo.outputPath('first-project-stage-all.png')});await staging.getByRole('button',{name:'Stage 383 files',exact:true}).click();await expect(staging).toHaveCount(0,{timeout:45000});
 await working.getByLabel('Summary',{exact:true}).fill('Initial public project');await working.getByRole('button',{name:'Review commit',exact:true}).click();await expect(working).toContainText('The complete staged file list is selected.');const visibleFiles=working.locator('.staged-group .changed-file');expect(await visibleFiles.count()).toBeLessThan(40);await visibleFiles.first().focus();await page.keyboard.press('End');await expect(visibleFiles.filter({hasText:'src/module-381.txt'})).toBeFocused();await page.keyboard.press('Home');await expect(visibleFiles.first()).toBeFocused();await page.keyboard.press('End');await visibleFiles.filter({hasText:'src/module-381.txt'}).click();await expect(page.getByLabel('Staged commit preview',{exact:true})).toContainText('module 381');await page.screenshot({path:testInfo.outputPath('first-project-complete-manifest.png')});await working.getByRole('button',{name:'Commit staged changes',exact:true}).click();await expect(page.locator('.push-current')).toBeEnabled({timeout:45000});expect(git(repo,['ls-tree','-r','--name-only','HEAD']).split('\n')).toHaveLength(383);
 await page.locator('.push-current').click();await page.getByRole('button',{name:'Add remote…',exact:true}).click();const setup=page.getByLabel('Add remote',{exact:true});await setup.getByLabel('Repository URL or local path',{exact:true}).fill(bare);await setup.getByRole('button',{name:'Review remote',exact:true}).click();await expect(setup.getByLabel('Review remote setup',{exact:true})).toContainText('origin');expect(git(repo,['remote'])).toBe('');await page.screenshot({path:testInfo.outputPath('first-project-add-remote.png')});await setup.getByRole('button',{name:'Add remote & continue',exact:true}).click();await expect(setup).toHaveCount(0);
 await page.getByLabel('Remote',{exact:true}).selectOption('origin');await page.getByLabel('Set this destination as upstream after push',{exact:true}).check();await page.getByRole('button',{name:'Check destination & review',exact:true}).click();await expect(page.getByText('First publication to this branch',{exact:false})).toBeVisible();await page.getByRole('button',{name:'Push reviewed branch',exact:true}).click();await expect(page.locator('.graph-actions')).toHaveCount(0,{timeout:45000});expect(git(bare,['rev-parse','main'])).toBe(git(repo,['rev-parse','HEAD']));expect(git(repo,['rev-parse','--abbrev-ref','main@{upstream}'])).toBe('origin/main');expect(git(repo,['show','-s','--format=%ae','HEAD'])).toBe('fixture@example.invalid');
});
test('Stage all refuses changed file contents and leaves an unborn index untouched',async({page})=>{
 test.setTimeout(90000);const repo=join(folder,'stage-all-stale');mkdirSync(repo);git(repo,['init','-b','main']);writeFileSync(join(repo,'a.txt'),'before\n');writeFileSync(join(repo,'b.txt'),'other\n');await connectRealCore(page,join(folder,'stage-all-stale.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.locator('.working-row').click();const working=page.getByLabel('Working changes',{exact:true});await working.getByRole('button',{name:'Stage all changes…',exact:true}).click();const review=working.getByLabel('Review Stage all',{exact:true});await expect(review.getByRole('button',{name:'Stage 2 files',exact:true})).toBeEnabled();writeFileSync(join(repo,'a.txt'),'after\n');await review.getByRole('button',{name:'Stage 2 files',exact:true}).click();await expect(review.getByRole('alert')).toContainText('Stage all selection changed. Review again.');expect(existsSync(join(repo,'.git/index'))).toBe(false);expect(readFileSync(join(repo,'a.txt'),'utf8')).toBe('after\n');
});

async function openBlockConflict(page:Page,name:string) {
 const repo=join(folder,name);mkdirSync(repo);git(repo,['init','-b','main']);git(repo,['config','user.name','Conflict Fixture']);git(repo,['config','user.email','conflict@example.invalid']);git(repo,['config','commit.gpgsign','false']);
 const base=Array.from({length:30},(_,i)=>`unchanged line ${i}`);writeFileSync(join(repo,'plan.txt'),base.join('\n')+'\n');git(repo,['add','.']);git(repo,['commit','-m','Plan base']);git(repo,['switch','-c','incoming']);
 const incoming=[...base];incoming[2]='incoming first';incoming[24]='incoming second';writeFileSync(join(repo,'plan.txt'),incoming.join('\n')+'\n');git(repo,['commit','-am','Incoming plan blocks']);const source=git(repo,['rev-parse','HEAD']);git(repo,['switch','main']);
 const current=[...base];current[2]='current first';current[24]='current second';writeFileSync(join(repo,'plan.txt'),current.join('\n')+'\n');git(repo,['commit','-am','Destination plan']);git(repo,['config','merge.conflictStyle','diff3']);const original=git(repo,['rev-parse','HEAD']);
 await connectRealCore(page,join(folder,`${name}.json`));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.locator(`#commit-${source}`).click({button:'right'});await page.getByRole('menuitem',{name:'Cherry-pick onto main…',exact:true}).click();await expect(page.getByRole('button',{name:'Start cherry-pick',exact:true})).toBeEnabled({timeout:45000});await page.getByRole('button',{name:'Start cherry-pick',exact:true}).click();
 const inspector=page.getByLabel('Cherry-pick working changes',{exact:true});await expect(inspector).toContainText('1 unresolved conflicts',{timeout:45000});await expect(page.getByLabel('Incoming conflict version',{exact:true})).toContainText('incoming first');return {repo,source,original,inspector};
}
test('cherry-pick diff3 conflict blocks resolve current and both without writing until review and apply',async({page},testInfo)=>{
 test.setTimeout(150000);const f=await openBlockConflict(page,'block-resolution');const before=readFileSync(join(f.repo,'plan.txt'),'utf8'),index=readFileSync(join(f.repo,'.git/index'));await page.getByRole('button',{name:'Edit result',exact:true}).click();const resolver=page.getByLabel('Conflict resolution editor',{exact:true});await expect(resolver).toContainText('Conflict 1 of 2');
 await expect(page.getByRole('button',{name:'Review edited result',exact:true})).toBeDisabled();const draft=page.getByRole('textbox',{name:'Edit merge result',exact:true});await draft.fill('<<<<<<<<< HEAD\nincomplete draft\n');await expect(resolver).toContainText('Incomplete conflict markers remain.');await expect(page.getByRole('button',{name:'Review edited result',exact:true})).toBeDisabled();await draft.fill(before);
 // Choosing directly from read-only inspection starts a draft. Revisit and undo
 // choices before review; no checkbox writes working content or staging.
 await resolver.getByRole('checkbox',{name:'Include current block',exact:true}).check();
 await resolver.getByRole('checkbox',{name:'Include incoming block',exact:true}).check();
 await resolver.getByRole('checkbox',{name:'Include incoming block',exact:true}).uncheck();
 await expect(resolver.locator('.conflict-result-highlight.current')).toHaveCount(1);
 await resolver.getByRole('button',{name:'Next conflict',exact:true}).click();await expect(resolver).toContainText('Conflict 2 of 2');await expect(page.getByLabel('Incoming conflict version',{exact:true})).toContainText('incoming second');
 await resolver.getByRole('checkbox',{name:'Include current block',exact:true}).check();await resolver.getByRole('checkbox',{name:'Include incoming block',exact:true}).check();await expect(resolver).toContainText('0 unresolved blocks');
 await resolver.getByRole('button',{name:'Previous conflict',exact:true}).click();await expect(resolver.getByRole('checkbox',{name:'Include current block',exact:true})).toBeChecked();await expect(resolver.getByRole('checkbox',{name:'Include incoming block',exact:true})).not.toBeChecked();
 await resolver.getByRole('checkbox',{name:'Include current block',exact:true}).uncheck();await expect(resolver).toContainText('1 unresolved blocks');await expect(resolver.getByRole('button',{name:'Review edited result',exact:true})).toBeDisabled();await resolver.getByRole('checkbox',{name:'Include current block',exact:true}).check();
 await expect(resolver.locator('.conflict-result-highlight')).toHaveCount(2);await expect(resolver.locator('.conflict-result-highlight.both')).toHaveCount(1);
 const editor=page.getByRole('textbox',{name:'Edit merge result',exact:true});await expect(editor).toHaveValue(/current first/);await expect(editor).toHaveValue(/current second\nincoming second/);await expect(editor).not.toHaveValue(/incoming first|<<<<<<<|=======|\|\|\|\|\|\|\|/);expect(readFileSync(join(f.repo,'plan.txt'),'utf8')).toBe(before);expect(readFileSync(join(f.repo,'.git/index'))).toEqual(index);
 await page.screenshot({path:testInfo.outputPath('three-way-conflict-blocks.png')});await page.getByRole('button',{name:'Review edited result',exact:true}).click();await expect(f.inspector.getByRole('button',{name:'Apply resolution',exact:true})).toBeEnabled();expect(readFileSync(join(f.repo,'plan.txt'),'utf8')).toBe(before);await f.inspector.getByRole('button',{name:'Apply resolution',exact:true}).click();await expect(f.inspector).toContainText('All conflicts resolved.',{timeout:45000});expect(git(f.repo,['show',':plan.txt'])).toContain('current second\nincoming second');await f.inspector.getByRole('button',{name:'Review cherry-pick commit',exact:true}).click();await f.inspector.getByRole('button',{name:'Finish cherry-pick',exact:true}).click();await expect(f.inspector).toHaveCount(0,{timeout:45000});expect(git(f.repo,['show','-s','--format=%P','HEAD'])).toBe(f.original);expect(git(f.repo,['ls-files','--unmerged'])).toBe('');
});
test('conflict choices open a draft directly and survive language changes without touching Git',async({page},testInfo)=>{
 test.setTimeout(120000);const f=await openBlockConflict(page,'block-direct');const before=readFileSync(join(f.repo,'plan.txt'),'utf8'),index=readFileSync(join(f.repo,'.git/index'));const resolver=page.getByLabel('Conflict resolution editor',{exact:true});
 await expect(page.getByRole('textbox',{name:'Edit merge result',exact:true})).toHaveAttribute('readonly','');await resolver.getByRole('checkbox',{name:'Include incoming block',exact:true}).check();await expect(page.getByRole('textbox',{name:'Edit merge result',exact:true})).not.toHaveAttribute('readonly','');await expect(resolver.getByRole('checkbox',{name:'Include incoming block',exact:true})).toBeChecked();
 await page.evaluate(()=>window.dispatchEvent(new StorageEvent('storage',{key:'gitnova.locale',newValue:'th'})));await expect(page.getByRole('checkbox',{name:'ใช้ข้อความฝั่งที่นำเข้าในจุดนี้',exact:true})).toBeChecked();await expect(page.locator('html')).toHaveAttribute('lang','th');await page.evaluate(()=>window.dispatchEvent(new StorageEvent('storage',{key:'gitnova.locale',newValue:'en'})));
 // Assert the original bytes after direct selection. A later manual edit becomes
 // the new draft; applying an old first-block choice must not overwrite it.
 const draft=page.getByRole('textbox',{name:'Edit merge result',exact:true});const value=await draft.inputValue();await f.inspector.getByRole('button',{name:'Back to diff',exact:true}).click();await expect(draft).toHaveValue(value);await page.getByRole('button',{name:'Edit result',exact:true}).click();await expect(draft).toHaveValue(value);await draft.fill('manual prefix\n'+value);await resolver.getByRole('checkbox',{name:'Include current block',exact:true}).check();await expect(draft).toHaveValue(/manual prefix/);await expect(draft).toHaveValue(/incoming first/);
 expect(readFileSync(join(f.repo,'plan.txt'),'utf8')).toBe(before);expect(readFileSync(join(f.repo,'.git/index'))).toEqual(index);expect(git(f.repo,['rev-parse','HEAD'])).toBe(f.original);await page.setViewportSize({width:900,height:760});const separation=await f.inspector.evaluate(el=>({files:el.querySelector('.working-files')!.getBoundingClientRect().bottom,resolution:el.querySelector('.merge-resolution')!.getBoundingClientRect().top}));expect(separation.resolution).toBeGreaterThanOrEqual(separation.files-1);await page.getByRole('separator',{name:'Resize diff area',exact:true}).focus();await page.keyboard.press('End');await page.screenshot({path:testInfo.outputPath('conflict-choice-draft-narrow.png')});
});
test('revert conflict block choices show the pre-commit side and stage only the reviewed draft',async({page})=>{
 test.setTimeout(150000);const repo=join(folder,'revert-block-choices');mkdirSync(repo);git(repo,['init','-b','main']);const base=Array.from({length:30},(_,i)=>`original line ${i}`);writeFileSync(join(repo,'plan.txt'),base.join('\n')+'\n');git(repo,['add','.']);git(repo,['commit','-m','Original plan']);const change=[...base];change[2]='change first';change[24]='change second';writeFileSync(join(repo,'plan.txt'),change.join('\n')+'\n');git(repo,['commit','-am','Change to revert']);const source=git(repo,['rev-parse','HEAD']);change[2]='later first';change[24]='later second';writeFileSync(join(repo,'plan.txt'),change.join('\n')+'\n');git(repo,['commit','-am','Later plan']);const tip=git(repo,['rev-parse','HEAD']);
 await connectRealCore(page,join(folder,'revert-block-choices.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.locator(`#commit-${source}`).click({button:'right'});await page.getByRole('menuitem',{name:'Revert on main…',exact:true}).click();await page.getByRole('button',{name:'Start revert',exact:true}).click();const panel=page.getByLabel('Revert working changes',{exact:true});await expect(panel).toContainText('1 unresolved conflicts',{timeout:45000});const resolver=page.getByLabel('Conflict resolution editor',{exact:true});await expect(resolver).toContainText('Pre-commit version');const before=readFileSync(join(repo,'plan.txt'),'utf8'),index=readFileSync(join(repo,'.git/index'));await resolver.getByRole('checkbox',{name:'Include incoming block',exact:true}).check();await resolver.getByRole('button',{name:'Next conflict',exact:true}).click();await resolver.getByRole('checkbox',{name:'Include incoming block',exact:true}).check();await expect(page.getByRole('textbox',{name:'Edit merge result',exact:true})).toHaveValue(base.join('\n')+'\n');expect(readFileSync(join(repo,'plan.txt'),'utf8')).toBe(before);expect(readFileSync(join(repo,'.git/index'))).toEqual(index);await resolver.getByRole('button',{name:'Review edited result',exact:true}).click();await panel.getByRole('button',{name:'Apply resolution',exact:true}).click();await expect(panel).toContainText('All conflicts resolved.',{timeout:45000});await panel.getByRole('button',{name:'Review revert commit',exact:true}).click();await panel.getByRole('button',{name:'Finish revert',exact:true}).click();await expect(panel).toHaveCount(0,{timeout:45000});expect(git(repo,['rev-parse','HEAD^'])).toBe(tip);expect(git(repo,['status','--porcelain'])).toBe('');expect(readFileSync(join(repo,'plan.txt'),'utf8')).toBe(base.join('\n')+'\n');
});
test('conflict editor refuses external file changes while keeping the unsaved draft visible',async({page})=>{
 test.setTimeout(120000);const f=await openBlockConflict(page,'block-external');await page.getByRole('button',{name:'Edit result',exact:true}).click();const editor=page.getByRole('textbox',{name:'Edit merge result',exact:true});await editor.fill('my unsaved resolution\n');const index=readFileSync(join(f.repo,'.git/index'));
 // Keep periodic observation paused: recovery must refresh explicitly, rather
 // than accidentally passing only after the five-second polling tick.
 await page.evaluate(()=>Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'hidden'}));
 writeFileSync(join(f.repo,'plan.txt'),'external resolution\n');await page.getByRole('button',{name:'Review edited result',exact:true}).click();await expect(f.inspector.getByRole('alert')).toContainText('Conflict content changed outside this editor.');await expect(editor).toHaveValue('my unsaved resolution\n');await f.inspector.getByRole('button',{name:'Back to diff',exact:true}).click();await expect(page.getByRole('button',{name:'Edit result',exact:true})).toBeEnabled();await expect(editor).toHaveValue('my unsaved resolution\n');await expect(f.inspector).toContainText('This draft was kept after the file or operation changed. Review it against the current file before staging.');await page.getByRole('button',{name:'Edit result',exact:true}).click();await page.getByRole('button',{name:'Review edited result',exact:true}).click();await expect(f.inspector.getByRole('button',{name:'Apply resolution',exact:true})).toBeEnabled();
 await page.evaluate(()=>{const w=window as unknown as {__TAURI_INTERNALS__:{invoke:(command:string,args:unknown)=>Promise<unknown>};conflictSnapshotReads?:number};const invoke=w.__TAURI_INTERNALS__.invoke;w.conflictSnapshotReads=0;w.__TAURI_INTERNALS__.invoke=async(command,args)=>{const result=await invoke(command,args);if(command==='repository_snapshot')w.conflictSnapshotReads=(w.conflictSnapshotReads??0)+1;return result;};Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'visible'});document.dispatchEvent(new Event('visibilitychange'));});
 await expect.poll(()=>page.evaluate(()=>(window as unknown as {conflictSnapshotReads:number}).conflictSnapshotReads)).toBeGreaterThan(0);
 await expect(f.inspector.getByRole('button',{name:'Apply resolution',exact:true})).toBeEnabled();await expect(page.locator('.dock-patch')).toContainText('external resolution');await expect(page.locator('.dock-patch')).toContainText('my unsaved resolution');expect(readFileSync(join(f.repo,'plan.txt'),'utf8')).toBe('external resolution\n');expect(readFileSync(join(f.repo,'.git/index'))).toEqual(index);expect(git(f.repo,['rev-parse','HEAD'])).toBe(f.original);
});


test('First Push uses connected account creation, requires public confirmation, then adds only the verified remote',async({page},testInfo)=>{
 test.setTimeout(90000);const repo=join(folder,'publish-from-push');mkdirSync(repo);git(repo,['init','-b','main']);git(repo,['commit','--allow-empty','-m','Publish initial']);const head=git(repo,['rev-parse','HEAD']);await connectRealCore(page,join(folder,'publish-from-push.json'));let creates=0;
 await page.exposeBinding('publicationProvider',async(_source,c:string,a:any)=>{
  if(c==='repository_create_options')return {account:'alice',namespaces:[{id:'user:alice',path:'alice'},{id:'org:team',path:'team'}],partial:false};
  if(c==='preview_repository_create')return {request:a.request,account:'alice',project:`alice/${a.request.name}`,cloneUrl:`https://github.example/alice/${a.request.name}.git`,token:'review-provider',created:null};
  if(c==='create_repository'){creates++;return {receipt:{id:'created-fixture',kind:'create_hosted_repository',status:'succeeded',summary:'Empty hosted repository created and verified; no code pushed',headBefore:head,headAfter:head},repository:{project:`alice/${a.request.name}`,cloneUrl:`https://github.example/alice/${a.request.name}.git`,webUrl:`https://github.example/alice/${a.request.name}`,visibility:a.request.visibility}};}
  return null;
 });
 await page.addInitScript(()=>{localStorage.setItem('gitnova.connections.v1',JSON.stringify([{id:'personal',label:'Personal GitHub',provider:'github',origin:'https://github.example',enabled:false}]));const w=window as unknown as {publicationProvider:(c:string,a:unknown)=>Promise<unknown>;__TAURI_INTERNALS__:{invoke:(c:string,a:any)=>Promise<unknown>}};const original=w.__TAURI_INTERNALS__.invoke;w.__TAURI_INTERNALS__.invoke=(c,a)=>c==='ci_connection'?Promise.resolve(null):['repository_create_options','preview_repository_create','create_repository'].includes(c)?w.publicationProvider(c,a):c==='host_account'?Promise.resolve({account:'alice',provider:a.profile.provider,origin:a.profile.origin}):original(c,a);});
 await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.getByRole('button',{name:'Settings',exact:true}).click();const settings=page.getByRole('dialog',{name:'Settings',exact:true});await expect(settings.getByRole('heading',{name:'Repository remotes',exact:true})).toHaveCount(0);await settings.getByRole('button',{name:'Close settings',exact:true}).click();
 await page.locator('.push-current').click();await expect(page.getByText('No remote is configured for this repository. Add a destination before pushing?',{exact:true})).toBeVisible();await page.getByRole('button',{name:'Add remote…',exact:true}).click();const setup=page.getByLabel('Add remote',{exact:true});await setup.getByRole('button',{name:'Manage connections in Settings…',exact:true}).click();await expect(settings).toBeVisible();await expect(settings.getByRole('heading',{name:'Repository remotes',exact:true})).toHaveCount(0);await settings.getByRole('button',{name:'Close settings',exact:true}).click();await expect(setup.getByRole('button',{name:'Manage connections in Settings…',exact:true})).toBeFocused();await setup.getByRole('button',{name:'Create new repository',exact:true}).click();await setup.getByLabel('Connection / account',{exact:true}).selectOption('personal');await expect(setup.getByLabel('Owner / namespace',{exact:true})).toHaveValue('user:alice');await expect(setup.getByLabel('Access',{exact:true})).toHaveValue('private');await setup.getByLabel('Repository name',{exact:true}).fill('project-alpha');await setup.getByLabel('Description',{exact:true}).fill('Original project description');await setup.getByLabel('Access',{exact:true}).selectOption('public');await setup.getByRole('button',{name:'Review repository creation',exact:true}).click();await expect(setup).toContainText('https://github.example/alice/project-alpha.git');expect(creates).toBe(0);expect(git(repo,['remote'])).toBe('');await expect(setup.getByRole('button',{name:'Create empty repository',exact:true})).toBeDisabled();await setup.getByRole('checkbox',{name:'I understand this repository will be public.',exact:true}).check();await page.screenshot({path:testInfo.outputPath('first-push-create-review.png')});await setup.getByRole('button',{name:'Create empty repository',exact:true}).click();await expect(setup).toContainText('Empty repository created.');expect(creates).toBe(1);expect(git(repo,['remote'])).toBe('');
 await setup.getByRole('button',{name:'Review remote',exact:true}).click();await expect(setup.getByLabel('Review remote setup',{exact:true})).toBeVisible();git(repo,['config','fixture.external','changed']);await setup.getByRole('button',{name:'Add remote & continue',exact:true}).click();await expect(setup.getByRole('alert')).toBeVisible();await expect(setup).toContainText('https://github.example/alice/project-alpha.git');expect(creates).toBe(1);expect(git(repo,['remote'])).toBe('');await setup.getByRole('button',{name:'Review remote',exact:true}).click();await setup.getByRole('button',{name:'Add remote & continue',exact:true}).click();await expect(setup).toHaveCount(0);await expect(page.getByLabel('Remote',{exact:true})).toHaveValue('origin');await expect(page.getByRole('checkbox',{name:'Set this destination as upstream after push',exact:true})).toBeChecked();expect(git(repo,['config','remote.origin.url'])).toBe('https://github.example/alice/project-alpha.git');expect(git(repo,['rev-parse','HEAD'])).toBe(head);expect(existsSync(join(repo,'.git/FETCH_HEAD'))).toBe(false);expect(creates).toBe(1);
});

test('Dark and Light themes persist without losing graph selection or commit drafts',async({page},testInfo)=>{
 await page.emulateMedia({reducedMotion:'reduce'});await connectRealCore(page,join(folder,'theme.json'));await page.goto('/');await expect(page.locator('html')).toHaveAttribute('data-theme','dark');await page.getByLabel('Add an existing repository').fill(repository);await page.getByRole('button',{name:'Open',exact:true}).click();const head=git(repository,['rev-parse','HEAD']);await page.locator(`#commit-${head}`).click();await page.locator('.working-row').click();await page.getByLabel('Summary',{exact:true}).fill('Keep theme draft');
 await page.getByRole('button',{name:'Settings',exact:true}).click();const settings=page.locator('.settings-dialog');await expect(settings.getByLabel('Theme',{exact:true})).toHaveValue('dark');await settings.getByLabel('Theme',{exact:true}).selectOption('light');await expect(page.locator('html')).toHaveAttribute('data-theme','light');await page.screenshot({path:testInfo.outputPath('light-general.png')});await settings.getByRole('button',{name:'Close settings',exact:true}).click();await expect(page.getByLabel('Summary',{exact:true})).toHaveValue('Keep theme draft');
 await page.locator(`#commit-${head}`).click();await expect(page.locator(`#commit-${head}`)).toHaveAttribute('aria-pressed','true');await expect(page.locator('.commit-inspector h2')).toHaveText('Merge session cache fix');await page.locator('.dock-files button').filter({hasText:'src/auth/token.ts'}).click();await expect(page.locator('.split-cell.add code').first()).toBeVisible();await expect(page.locator('.split-cell.remove code').first()).toBeVisible();await page.screenshot({path:testInfo.outputPath('light-graph-diff.png')});
 const contrasts=await page.evaluate(()=>{
  function rgb(value:string){return (value.match(/[\d.]+/g)??[]).slice(0,3).map(Number);}
  function luminance(values:number[]){const [r,g,b]=values.map(n=>{n/=255;return n<=.04045?n/12.92:((n+.055)/1.055)**2.4;});return .2126*r+.7152*g+.0722*b;}
  return ['.subject','.commit-date','.detail-heading','.split-cell.add code','.split-cell.remove code'].flatMap(selector=>{const el=document.querySelector(selector);if(!el)return [];let node:Element|null=el;let bg='';while(node){bg=getComputedStyle(node).backgroundColor;if(bg!=='rgba(0, 0, 0, 0)')break;node=node.parentElement;}const fg=luminance(rgb(getComputedStyle(el).color)),back=luminance(rgb(bg));return [{selector,ratio:(Math.max(fg,back)+.05)/(Math.min(fg,back)+.05)}];});
 });expect(contrasts).toHaveLength(5);for(const value of contrasts)expect(value.ratio,value.selector).toBeGreaterThanOrEqual(4.5);
 await page.getByRole('button',{name:'Settings',exact:true}).click();await settings.getByRole('tab',{name:'FAQ',exact:true}).click();await page.screenshot({path:testInfo.outputPath('light-faq.png')});await settings.getByRole('button',{name:'Close settings',exact:true}).click();await page.reload();await expect(page.locator('html')).toHaveAttribute('data-theme','light');await page.getByRole('button',{name:'Settings',exact:true}).click();await expect(settings.getByLabel('Theme',{exact:true})).toHaveValue('light');await settings.getByLabel('Theme',{exact:true}).selectOption('dark');await expect(page.locator('html')).toHaveAttribute('data-theme','dark');await settings.getByRole('button',{name:'Close settings',exact:true}).click();expect(git(repository,['rev-parse','HEAD'])).toBe(head);expect(git(repository,['status','--porcelain'])).toContain('pending.txt');
});

test('Stage and Unstage hunk preserve the other block and working file',async({page},testInfo)=>{
 const repo=join(folder,'hunk-ui');mkdirSync(repo);git(repo,['init','-b','main']);const body=(a:string,b:string)=>Array.from({length:45},(_,i)=>`line ${i}: ${i===2?a:i===36?b:'context'}\n`).join('');writeFileSync(join(repo,'file.txt'),body('base','base'));git(repo,['add','.']);git(repo,['commit','-m','Hunk base']);writeFileSync(join(repo,'file.txt'),body('first','second'));
 await connectRealCore(page,join(folder,'hunk-ui.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.locator('.working-row').click();await expect(page.getByRole('button',{name:'Stage hunk 1',exact:true})).toBeVisible();await page.screenshot({path:testInfo.outputPath('hunk-stage-review.png')});await page.getByRole('button',{name:'Stage hunk 1',exact:true}).click();await expect(page.getByRole('button',{name:'Stage hunk 1',exact:true})).toBeVisible();await expect.poll(()=>git(repo,['show',':file.txt'])).toBe(body('first','base').trim());expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe(body('first','second'));
 await page.getByRole('region',{name:'Staged files',exact:true}).locator('.changed-file').click();await expect(page.getByRole('button',{name:'Unstage hunk 1',exact:true})).toBeVisible();await page.getByRole('button',{name:'Unified',exact:true}).click();await page.getByRole('button',{name:'Unstage hunk 1',exact:true}).click();await expect.poll(()=>git(repo,['show',':file.txt'])).toBe(body('base','base').trim());expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe(body('first','second'));
});

test('Graph-owned rebase resolves a conflict and continues without changing its target branch',async({page},testInfo)=>{
 test.setTimeout(120000);const repo=join(folder,'rebase-ui');mkdirSync(repo);git(repo,['init','-b','main']);writeFileSync(join(repo,'file.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Base']);git(repo,['checkout','-b','feature']);writeFileSync(join(repo,'file.txt'),'feature\n');git(repo,['commit','-am','Feature change']);const original=git(repo,['rev-parse','HEAD']);git(repo,['checkout','main']);writeFileSync(join(repo,'file.txt'),'target\n');git(repo,['commit','-am','Target change']);git(repo,['checkout','-b','target-side']);writeFileSync(join(repo,'extra.txt'),'target side\n');git(repo,['add','.']);git(repo,['commit','-m','Target side']);git(repo,['checkout','main']);git(repo,['merge','--no-ff','target-side','-m','Merge target side']);const target=git(repo,['rev-parse','HEAD']);git(repo,['checkout','feature']);
 await connectRealCore(page,join(folder,'rebase-ui.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.locator(`#commit-${target}`).click({button:'right'});await page.getByRole('menuitem',{name:'Rebase feature onto this commit…',exact:true}).click();await expect(page.getByText('Replay 1 commits onto the selected target.',{exact:false})).toBeVisible();await expect(page.getByLabel('Mainline parent · change baseline',{exact:true})).toHaveCount(0);await expect(page.getByRole('button',{name:'Start rebase',exact:true})).toBeDisabled();expect(git(repo,['rev-parse','HEAD'])).toBe(original);await page.getByRole('checkbox',{name:'I understand rebase changes commit IDs; shared history needs coordination.',exact:true}).check();await page.getByRole('button',{name:'Start rebase',exact:true}).click();const panel=page.getByRole('complementary',{name:'Rebase working changes',exact:true});await expect(panel).toBeVisible({timeout:45000});await panel.getByText('Whole-file choices',{exact:true}).click();await panel.getByRole('button',{name:'Use commit being replayed',exact:true}).click();await page.getByRole('button',{name:'Apply resolution',exact:true}).click();await expect(panel).toContainText('All conflicts resolved.');await expect(panel.getByLabel('Rebase message',{exact:true})).toHaveCount(0);await panel.getByRole('button',{name:'Review continue rebase',exact:true}).click();await expect(panel.getByRole('button',{name:'Continue rebase',exact:true})).toBeEnabled();await expect(page.locator('.commit-diff-dock .dock-patch')).toContainText('feature');await page.screenshot({path:testInfo.outputPath('rebase-continue-review.png')});await panel.getByRole('button',{name:'Continue rebase',exact:true}).click();await expect.poll(()=>git(repo,['rev-parse','HEAD^'])).toBe(target);expect(git(repo,['rev-parse','main'])).toBe(target);expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('feature\n');expect(git(repo,['status','--porcelain'])).toBe('');
});

test('Worktree metadata review locks and unlocks without losing dirty work',async({page})=>{
 const repo=join(folder,'worktree-maintenance'),linked=join(folder,'metadata-linked');mkdirSync(repo);git(repo,['init','-b','main']);writeFileSync(join(repo,'file.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Metadata base']);git(repo,['worktree','add','-b','side',linked]);writeFileSync(join(linked,'file.txt'),'keep local work\n');await connectRealCore(page,join(folder,'worktree-maintenance.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await expect(page.locator('.commit-row')).toHaveCount(1);await page.keyboard.press('Control+o');const entry=page.locator('.worktree-entry').filter({has:page.locator('small',{hasText:pathLabel(linked)})});await entry.getByText('Worktree metadata',{exact:true}).click();await entry.getByRole('button',{name:'Lock worktree…',exact:true}).click();await entry.getByRole('button',{name:'Apply metadata change',exact:true}).click();await expect.poll(()=>git(repo,['worktree','list','--porcelain'])).toContain('locked');expect(readFileSync(join(linked,'file.txt'),'utf8')).toBe('keep local work\n');await entry.getByRole('button',{name:'Unlock worktree…',exact:true}).click();await entry.getByRole('button',{name:'Apply metadata change',exact:true}).click();await expect.poll(()=>git(repo,['worktree','list','--porcelain'])).not.toContain('locked');expect(existsSync(linked)).toBe(true);
});

test('Selected submodule URL synchronization preserves its dirty checkout and recorded pointer',async({page},testInfo)=>{
 const parent=join(folder,'sync-parent'),old=join(folder,'sync-old'),next=join(folder,'sync-next');for(const root of [parent,old,next]){mkdirSync(root);git(root,['init','-b','main']);writeFileSync(join(root,'file.txt'),'base\n');git(root,['add','.']);git(root,['commit','-m','Sync fixture']);}git(parent,['-c','protocol.file.allow=always','submodule','add',old,'child']);git(parent,['commit','-am','Record child']);git(parent,['config','--file','.gitmodules','submodule.child.url',next]);writeFileSync(join(parent,'child/file.txt'),'keep child edits\n');const childHead=git(join(parent,'child'),['rev-parse','HEAD']);const recorded=git(parent,['ls-files','--stage','child']);
 await connectRealCore(page,join(folder,'sync-parent.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(parent);await page.getByRole('button',{name:'Open',exact:true}).click();const group=page.getByRole('region',{name:'Branch submodules',exact:true});await group.getByRole('button',{name:/Manage submodule/}).click();await group.getByRole('button',{name:'Sync URLs…',exact:true}).click();const review=group.getByRole('region',{name:'Review submodule URL synchronization',exact:true});await expect(review).toContainText(next);await page.screenshot({path:testInfo.outputPath('submodule-sync-review.png')});await review.getByRole('button',{name:'Sync URLs',exact:true}).click();await expect.poll(()=>git(join(parent,'child'),['config','remote.origin.url'])).toBe(next);expect(git(join(parent,'child'),['rev-parse','HEAD'])).toBe(childHead);expect(git(parent,['ls-files','--stage','child'])).toBe(recorded);expect(readFileSync(join(parent,'child/file.txt'),'utf8')).toBe('keep child edits\n');
});

test('large Amend reviews all 107 staged files with per-file patches and preserves unstaged work',async({page},testInfo)=>{
 test.setTimeout(120000);
 const repo=join(folder,'amend-large');mkdirSync(repo);git(repo,['init','-b','main']);writeFileSync(join(repo,'file.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Original root']);const old=git(repo,['rev-parse','HEAD']);
 for(let i=0;i<107;i++)writeFileSync(join(repo,`change-${String(i).padStart(3,'0')}.txt`),`file ${String(i).padStart(3,'0')}\n${'reviewable content\n'.repeat(600)}\n`);
 git(repo,['add','.']);const tree=git(repo,['write-tree']);writeFileSync(join(repo,'file.txt'),'private unstaged work\n');
 await connectRealCore(page,join(folder,'amend-large.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.locator('.working-row').click();
 const panel=page.getByRole('complementary',{name:'Working changes',exact:true});await panel.getByRole('checkbox',{name:'Amend last commit',exact:true}).check();await panel.getByRole('button',{name:'Review amend',exact:true}).click();await expect(panel).toContainText('The complete staged file list is selected.');await expect(panel.locator('.staged-group .changed-file')).toHaveCount(107);
 await panel.locator('.staged-group .changed-file').filter({hasText:'change-106.txt'}).click();await expect(page.getByLabel('Amend delta preview',{exact:true})).toContainText('file 106');await expect(panel.getByRole('button',{name:'Amend reviewed commit',exact:true})).toBeEnabled();await page.screenshot({path:testInfo.outputPath('large-amend-per-file.png')});await panel.getByRole('button',{name:'Amend reviewed commit',exact:true}).click();await expect(panel).toContainText('Last commit amended; original retained for recovery');
 expect(git(repo,['rev-parse','HEAD'])).not.toBe(old);expect(git(repo,['rev-parse','HEAD^{tree}'])).toBe(tree);expect(git(repo,['ls-tree','-r','--name-only','HEAD']).split('\n')).toHaveLength(108);expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('private unstaged work\n');
});

test('new remote branch with long shared history uses bounded review and pushes the complete tip',async({page},testInfo)=>{
 const repo=join(folder,'long-push'),bare=join(folder,'long-push.git');mkdirSync(repo);git(repo,['init','-b','main']);git(repo,['commit','--allow-empty','-m','Shared base']);const base=git(repo,['rev-parse','HEAD']);git(folder,['init','--bare',bare]);git(repo,['remote','add','origin',bare]);git(repo,['push','origin','main']);
 let stream='';for(let n=1;n<=520;n++){const subject=`Feature history ${n}`,parent=n===1?base:`:${n-1}`;stream+=`commit refs/heads/feature\nmark :${n}\ncommitter GitNova Test <test@example.invalid> ${1700000000+n} +0000\ndata ${subject.length}\n${subject}\nfrom ${parent}\n\n`;}
 execFileSync('git',['-C',repo,'fast-import','--quiet'],{input:stream});git(repo,['switch','feature']);const tip=git(repo,['rev-parse','HEAD']);
 await connectRealCore(page,join(folder,'long-push.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await expect(page.locator('.push-current')).toBeEnabled();await page.locator('.push-current').click();await page.getByRole('button',{name:'Check destination & review',exact:true}).click();
 const review=page.locator('.push-review');await expect(review).toContainText('521 commits in this branch history');await expect(review).toContainText('Showing the latest 500 of 521 commits.');await expect(review).toContainText('These are not necessarily new commits or objects to upload.');await expect(review.locator('.outgoing-commits > div')).toHaveCount(500);await expect(page.getByRole('button',{name:'Push reviewed branch',exact:true})).toBeEnabled();expect(git(bare,['for-each-ref','--format=%(refname)','refs/heads/feature'])).toBe('');
 await page.screenshot({path:testInfo.outputPath('long-branch-push-review.png')});await page.getByRole('button',{name:'Push reviewed branch',exact:true}).click();await expect(page.locator('.graph-actions')).toHaveCount(0,{timeout:45000});expect(git(bare,['rev-parse','feature'])).toBe(tip);expect(git(bare,['rev-list','--count','feature'])).toBe('521');expect(git(bare,['rev-parse','main'])).toBe(base);expect(git(repo,['rev-parse','HEAD'])).toBe(tip);expect(git(repo,['status','--porcelain'])).toBe('');
});


test('auto fetch defaults to one minute, preserves checkout and selection, pauses hidden and can be disabled',async({page},testInfo)=>{
 const writer=join(folder,'auto-writer'),repo=join(folder,'auto-local');mkdirSync(writer);git(writer,['init','-b','main']);writeFileSync(join(writer,'file.txt'),'base\n');git(writer,['add','.']);git(writer,['commit','-m','Auto base']);git(folder,['clone',writer,repo]);const head=git(repo,['rev-parse','HEAD']);
 writeFileSync(join(repo,'file.txt'),'staged draft\n');git(repo,['add','file.txt']);writeFileSync(join(repo,'file.txt'),'unstaged draft\n');const index=readFileSync(join(repo,'.git/index'));
 let fetches=0;await connectRealCore(page,join(folder,'auto-fetch.json'),command=>{if(command==='auto_fetch')fetches++;},null);
 const clock=new Date('2026-01-01T00:00:00Z');await page.clock.install({time:clock});await page.clock.pauseAt(new Date(clock.getTime()+1000));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.locator(`#commit-${head}`).click();
 writeFileSync(join(writer,'remote.txt'),'incoming\n');git(writer,['add','.']);git(writer,['commit','-m','Incoming auto fetched commit']);const incoming=git(writer,['rev-parse','HEAD']);
 await page.clock.fastForward(59000);expect(fetches).toBe(0);await page.clock.fastForward(1000);await expect.poll(()=>fetches).toBe(1);await expect(page.locator('.auto-fetch-status')).toHaveText('Auto fetched',{timeout:45000});await expect(page.locator(`#commit-${incoming}`)).toBeVisible();await expect(page.locator(`#commit-${head}`)).toHaveAttribute('aria-pressed','true');expect(git(repo,['rev-parse','HEAD'])).toBe(head);expect(git(repo,['rev-parse','origin/main'])).toBe(incoming);expect(readFileSync(join(repo,'.git/index'))).toEqual(index);expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('unstaged draft\n');
 await page.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,get:()=>true});document.dispatchEvent(new Event('visibilitychange'));});await page.clock.fastForward(180000);expect(fetches).toBe(1);await page.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,get:()=>false});document.dispatchEvent(new Event('visibilitychange'));});await page.clock.fastForward(1000);await expect.poll(()=>fetches).toBe(2);await expect(page.locator('.auto-fetch-status')).toHaveText('Auto fetched');
 await page.keyboard.press('Control+,');const settings=page.getByRole('dialog',{name:'Settings',exact:true});
 // A paused fake clock must also advance React's deferred module reveal.
 await expect.poll(async()=>{await page.clock.runFor(50);return settings.isVisible();}).toBe(true);
 await expect(settings.getByLabel('Auto fetch',{exact:true})).toHaveValue('60');await page.clock.fastForward(120000);expect(fetches).toBe(2);await settings.getByLabel('Auto fetch',{exact:true}).selectOption('0');await settings.getByRole('button',{name:'Close settings',exact:true}).click();await page.clock.fastForward(180000);expect(fetches).toBe(2);expect(await page.evaluate(()=>localStorage.getItem('gitnova.auto-fetch-seconds'))).toBe('0');await expect(page.locator('.auto-fetch-status')).toHaveCount(0);await page.screenshot({path:testInfo.outputPath('auto-fetch-preserved-graph.png')});
});

test('auto fetch failures back off without dialogs or repeated immediate retries',async({page})=>{
 const repo=join(folder,'auto-failure');mkdirSync(repo);git(repo,['init','-b','main']);git(repo,['commit','--allow-empty','-m','Failure fixture']);git(repo,['remote','add','origin',join(folder,'missing-remote.git')]);
 let fetches=0;await connectRealCore(page,join(folder,'auto-failure.json'),command=>{if(command==='auto_fetch')fetches++;},30);const clock=new Date('2026-01-01T00:00:00Z');await page.clock.install({time:clock});await page.clock.pauseAt(new Date(clock.getTime()+1000));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await expect(page.locator('.commit-row')).toHaveCount(1);
 await page.clock.fastForward(30000);await expect(page.locator('.auto-fetch-status')).toHaveText('Auto fetch paused',{timeout:45000});expect(fetches).toBe(1);await expect(page.getByRole('dialog')).toHaveCount(0);await expect(page.getByRole('dialog',{name:'Settings',exact:true})).not.toBeVisible();await page.clock.fastForward(59000);expect(fetches).toBe(1);await page.clock.fastForward(1000);await expect.poll(()=>fetches).toBe(2);await expect(page.locator('.auto-fetch-status')).toHaveText('Auto fetch paused');expect(git(repo,['status','--porcelain'])).toBe('');
});


test('initialize repository reviews an existing project then opens an unborn graph', async ({page}, testInfo) => {
  test.setTimeout(120000);
  const destination=join(folder,'init-existing-project');mkdirSync(destination);writeFileSync(join(destination,'README.md'),'Existing project\n');
  await connectRealCore(page,join(folder,'init-catalog.json'));await page.goto('/');
  await page.locator('.init-controls > summary').click();const controls=page.locator('.init-controls');
  await controls.getByLabel('Repository folder',{exact:true}).fill(destination);
  await controls.getByLabel('Initial branch',{exact:true}).fill('develop');
  await controls.getByRole('button',{name:'Review initialization',exact:true}).click();
  await expect(controls.locator('.clone-preview')).toContainText(pathLabel(destination));expect(existsSync(join(destination,'.git'))).toBe(false);
  await controls.getByRole('button',{name:'Initialize & open graph',exact:true}).click();
  await expect(page.getByText('No commits yet',{exact:true})).toBeVisible();await expect(page.locator('.branch-current')).toContainText('develop');
  await page.locator('.working-row').click();
  await expect(page.locator('.working-detail')).toContainText('README.md');
  expect(readFileSync(join(destination,'README.md'),'utf8')).toBe('Existing project\n');expect(git(destination,['ls-files'])).toBe('');
  await page.screenshot({path:testInfo.outputPath('initialized-project.png')});
});


test('graph columns resize together, persist, reset and keep selection and scroll alignment',async({page},testInfo)=>{
  test.setTimeout(120000);
  await page.setViewportSize({width:1440,height:900});
  await connectRealCore(page,join(folder,'column-widths.json'));await page.goto('/');
  await page.evaluate(()=>localStorage.removeItem('gitnova.history-column-widths.v1'));await page.reload();
  await page.getByLabel('Add an existing repository').fill(repository);await page.getByRole('button',{name:'Open',exact:true}).click();
  const selected=await page.locator('.commit-row.selected').getAttribute('id');
  const widths=()=>page.locator('.history-heading > span').evaluateAll(nodes=>nodes.map(n=>Math.round(n.getBoundingClientRect().width)));
  for(const [index,label] of ['Branch / Tag','Graph','Commit message','CI','Author','Date'].entries()){
    const before=(await widths())[index];
    const separator=page.getByRole('separator',{name:`Resize ${label} column`,exact:true});
    await separator.scrollIntoViewIfNeeded();const box=(await separator.boundingBox())!;
    await page.mouse.move(box.x+box.width/2,box.y+box.height/2);await page.mouse.down();await page.mouse.move(box.x+box.width/2+40,box.y+box.height/2,{steps:5});await page.mouse.up();
    await expect.poll(async()=>(await widths())[index]).toBeGreaterThanOrEqual(before+35);
  }
  const resized=await widths();
  await expect(page.locator('.commit-row.selected')).toHaveAttribute('id',selected!);
  const aligned=()=>page.evaluate(()=>{
    const header=[...document.querySelectorAll('.history-heading > span')].map(n=>n.getBoundingClientRect());
    const row=[...document.querySelector('.commit-row')!.children].map(n=>n.getBoundingClientRect());
    return header.every((box,i)=>Math.abs(box.left-row[i].left)<1.1&&Math.abs(box.width-row[i].width)<1.1);
  });
  await expect.poll(aligned).toBe(true);
  await page.reload();await expect(page.locator('.commit-row')).not.toHaveCount(0);await expect.poll(widths).toEqual(resized);
  await page.locator('.history-scroll').evaluate(n=>{n.scrollLeft=250;});await expect.poll(aligned).toBe(true);
  const divider=page.getByRole('separator',{name:'Resize CI column',exact:true});await divider.scrollIntoViewIfNeeded();await divider.focus();await page.keyboard.press('ArrowRight');await expect.poll(async()=>(await widths())[3]).toBe(resized[3]+10);
  await divider.dblclick();await expect.poll(async()=>(await widths())[3]).toBe(140);
  await page.setViewportSize({width:780,height:700});await expect.poll(aligned).toBe(true);
  await page.locator('.history-scroll').evaluate(n=>{n.scrollLeft=0;});await expect.poll(aligned).toBe(true);
  await page.screenshot({path:testInfo.outputPath('resizable-graph-columns.png')});
});

test('file and code investigation opens the matching diff and compares branches across repositories without checkout',async({page},testInfo)=>{
  test.setTimeout(120000);const repos=[join(folder,'investigate-api'),join(folder,'investigate-web')];
  for(const repo of repos){mkdirSync(repo);git(repo,['init','-b','main']);writeFileSync(join(repo,'a-first.txt'),'base\n');writeFileSync(join(repo,'z-code.txt'),'before\n');git(repo,['add','.']);git(repo,['commit','-m','Investigation base']);git(repo,['branch','release']);git(repo,['checkout','-b','develop']);writeFileSync(join(repo,'a-first.txt'),'another change\n');writeFileSync(join(repo,'z-code.txt'),'after unique archaeology phrase\n');git(repo,['commit','-am','Introduce investigated behavior']);writeFileSync(join(repo,'draft.txt'),'preserve draft\n');}
  const before=repos.map(repo=>({head:git(repo,['rev-parse','HEAD']),index:readFileSync(join(repo,'.git/index')),refs:git(repo,['show-ref'])}));
  await connectRealCore(page,join(folder,'investigation-state.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repos[0]);await page.getByRole('button',{name:'Open',exact:true}).click();await addSearchRepo(page,repos[1]);
  await expect(page.getByRole('button',{name:'Search commits…',exact:true})).toBeEnabled();await page.keyboard.press('ControlOrMeta+k');const search=page.getByRole('region',{name:'Commit search',exact:true});await search.getByLabel('Search mode',{exact:true}).selectOption('history');await search.getByLabel('Literal repository path (optional)',{exact:true}).fill('z-code.txt');await search.getByLabel('Literal code phrase (optional)',{exact:true}).fill('unique archaeology phrase');await search.getByLabel('Commit search scope',{exact:true}).selectOption('workspace');await search.getByRole('button',{name:'Search',exact:true}).click();await expect(search.locator('.commit-search-result')).toHaveCount(2);await expect(search.locator('.investigation-evidence')).toContainText('investigate-api');await page.screenshot({path:testInfo.outputPath('file-code-investigation.png')});
  await search.locator('.commit-search-result').filter({hasText:'investigate-api'}).click();await expect(search).toBeHidden();await expect(page.locator('.dock-file-heading')).toContainText('z-code.txt');
  await expect(page.getByRole('button',{name:'Search commits…',exact:true})).toBeEnabled();await page.keyboard.press('ControlOrMeta+k');await search.getByLabel('Search mode',{exact:true}).selectOption('compare');await search.getByRole('button',{name:'Search',exact:true}).click();await expect(search.locator('.investigation-evidence')).toContainText('1 source-only · 0 target-only · 2 files differ');await expect(search.locator('.commit-search-result')).toHaveCount(2);await expect(search).toContainText('does not certify release readiness');await page.screenshot({path:testInfo.outputPath('cross-repository-branch-evidence.png')});
  await search.getByLabel('Target branch',{exact:true}).selectOption({label:'Enter branch name…'});await search.getByLabel('Target branch · Branch name',{exact:true}).fill('missing-release');await search.getByRole('button',{name:'Search',exact:true}).click();await expect(search.locator('.investigation-evidence > div')).toHaveCount(2);await expect(search.locator('.commit-search-result')).toHaveCount(0);await expect(search).toContainText('Results are incomplete.');
  for(let i=0;i<repos.length;i++){expect(git(repos[i],['rev-parse','HEAD'])).toBe(before[i].head);expect(git(repos[i],['show-ref'])).toBe(before[i].refs);expect(readFileSync(join(repos[i],'.git/index'))).toEqual(before[i].index);expect(readFileSync(join(repos[i],'draft.txt'),'utf8')).toBe('preserve draft\n');}
});

test('connection commit identities separate hosts in Settings and real commits without changing Git config', async ({page},testInfo) => {
  const rows=[{id:'personal',label:'Personal',provider:'github',origin:'https://public.example',enabled:false},{id:'work',label:'Work',provider:'gitlab',origin:'https://work.example',enabled:false}];
  const repos=rows.map(row=>{const repo=join(folder,`identity-${row.id}`);mkdirSync(repo);git(repo,['init','-b','main']);git(repo,['config','user.name','Fallback']);git(repo,['config','user.email','fallback@example.invalid']);git(repo,['config','commit.gpgsign','false']);git(repo,['config','core.hooksPath','.git/no-hooks']);writeFileSync(join(repo,'file.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','base']);git(repo,['remote','add','origin',`${row.origin}/owner/repository.git`]);writeFileSync(join(repo,'file.txt'),'change\n');git(repo,['add','file.txt']);return repo;});
  const before=repos.map(repo=>readFileSync(join(repo,'.git/config'),'utf8'));
  await connectRealCore(page,join(folder,'identity-ui.json'));
  await page.addInitScript(values=>{
    localStorage.setItem('gitnova.connections.v1',JSON.stringify(values));
    // Authentication is unrelated to author settings. Never query real Keychain
    // accounts or contact providers; all identity commands use the real core.
    const host=window as unknown as {__TAURI_INTERNALS__:{invoke:(command:string,args:Record<string,unknown>)=>Promise<unknown>}};
    const original=host.__TAURI_INTERNALS__.invoke;
    host.__TAURI_INTERNALS__.invoke=(command,args)=>command==='host_account'?Promise.resolve({...args.profile as object,account:null}):original(command,args);
  },rows);
  await page.goto('/');await page.getByLabel('Add an existing repository').fill(repos[0]);await page.getByRole('button',{name:'Open',exact:true}).click();await page.locator('.working-row').click();
  await expect(page.locator('.commit-identity-notice')).toContainText('Fallback');
  await page.keyboard.press('Control+,');const settings=page.locator('dialog.settings-dialog');await settings.getByRole('tab',{name:'Connections',exact:true}).click();
  await expect(settings.locator('.connection-commit-identity')).toHaveCount(0);
  for(const row of rows){
    const disclosure=settings.getByRole('article',{name:row.label,exact:true}).locator('.identity-disclosure summary');
    await disclosure.click();
    const form=settings.getByRole('form',{name:`Commit identity for ${row.origin}`,exact:true});await form.getByLabel('Commit name',{exact:true}).fill(row.label);
    await disclosure.click();await disclosure.click();
    await expect(form.getByLabel('Commit name',{exact:true})).toHaveValue(row.label);
    await form.getByLabel('Commit email',{exact:true}).fill(`${row.id}@example.invalid`);await form.getByRole('button',{name:'Save commit identity',exact:true}).click();await expect(form).toContainText(`Saved commit identity: ${row.label}`);}
  await page.screenshot({path:testInfo.outputPath('connection-commit-identities.png')});await page.keyboard.press('Escape');await expect(settings).not.toBeVisible();
  for(let i=0;i<repos.length;i++){
    if(i){await page.locator('.repo-picker').click();await page.getByLabel('Add an existing repository').fill(repos[i]);await page.getByRole('button',{name:'Open',exact:true}).click();await page.locator('.working-row').click();}
    const working=page.getByLabel('Working changes',{exact:true});await expect(working.locator('.commit-identity-notice')).toContainText(`${rows[i].id}@example.invalid`);
    await working.getByLabel('Summary',{exact:true}).fill(`Scoped ${rows[i].label} commit`);await working.getByRole('button',{name:'Review commit',exact:true}).click();await working.getByRole('button',{name:'Commit staged changes',exact:true}).click();
    await expect.poll(()=>git(repos[i],['show','-s','--format=%an|%ae|%cn|%ce','HEAD'])).toBe(`${rows[i].label}|${rows[i].id}@example.invalid|${rows[i].label}|${rows[i].id}@example.invalid`);
    expect(readFileSync(join(repos[i],'.git/config'),'utf8')).toBe(before[i]);
  }
});

test('graph Terminal action opens the selected repository dock without losing graph context',async({page},testInfo)=>{
 await connectRealCore(page,join(folder,'terminal-action.json'));await page.goto('/');
 await page.getByLabel('Add an existing repository').fill(repository);await page.getByRole('button',{name:'Open',exact:true}).click();
 await expect(page.locator('.terminal-toggle')).toBeEnabled();
 const selected=await page.locator('.commit-row.selected').getAttribute('id');
 // Only the PTY transport is emulated here; workspace and graph read real Git.
 await page.evaluate(async path=>{
  const {api}=await import('/src/api.ts');let opened=0;
  api.terminalOpen=async()=>{opened++;(window as any).terminalOpenCount=opened;return{id:'test-terminal',path,shell:'/bin/sh'};};
  api.terminalRead=async()=>({data:[],dropped:false,exited:false});(window as any).terminalWrites=[];api.terminalWrite=async(_membership,_session,data)=>{(window as any).terminalWrites.push(data);};api.terminalResize=async()=>{};api.terminalClose=async()=>{};
 },repository);
 await page.locator('.terminal-toggle').click();await expect(page.getByRole('region',{name:'Repository terminal',exact:true})).toBeVisible();
 await expect(page.locator('.terminal-context')).toContainText(repository);
 await expect(page.locator('.xterm-rows')).toContainText(`GitNova ${appVersion}`);
 expect(await page.evaluate(()=>(window as any).terminalWrites)).toEqual([]);
 await page.getByRole('button',{name:'Hide terminal',exact:true}).click();await expect(page.locator('.repository-terminal')).toBeHidden();
 await page.locator('.terminal-toggle').click();await expect(page.locator('.repository-terminal')).toBeVisible();
 expect(await page.evaluate(()=>(window as any).terminalOpenCount)).toBe(1);
 await expect(page.locator('.xterm-rows')).toContainText(`GitNova ${appVersion}`);
 expect((await page.locator('.xterm-rows').innerText()).split(`GitNova ${appVersion}`).length-1).toBe(1);
 await page.locator('.repository-terminal').screenshot({path:testInfo.outputPath('terminal-welcome.png')});
 await page.locator('.xterm-helper-textarea').pressSequentially('echo test');await page.locator('.xterm-helper-textarea').press('Enter');
 await expect.poll(()=>page.evaluate(()=>(window as any).terminalWrites.join(''))).toBe('echo test\r');
 expect(await page.locator('.commit-row.selected').getAttribute('id')).toBe(selected);
 await page.locator('.repository-terminal').getByRole('button',{name:'End session',exact:true}).click();
 await page.locator('.terminal-end-review').getByRole('button',{name:'End session',exact:true}).click();await expect(page.locator('.repository-terminal')).toHaveCount(0);
});

test('terminal idle setting persists and verified expiry removes a hidden session',async({page})=>{
 await connectRealCore(page,join(folder,'terminal-idle.json'));await page.goto('/');
 await page.getByRole('button',{name:'Settings',exact:true}).click();
 const settings=page.locator('dialog.settings-dialog');await expect(settings.getByLabel('Terminal idle timeout')).toHaveValue('0');
 await settings.getByLabel('Terminal idle timeout').selectOption('30');await page.keyboard.press('Escape');await page.reload();
 await page.getByRole('button',{name:'Settings',exact:true}).click();await expect(settings.getByLabel('Terminal idle timeout')).toHaveValue('30');await page.keyboard.press('Escape');
 await page.getByLabel('Add an existing repository').fill(repository);await page.getByRole('button',{name:'Open',exact:true}).click();
 await page.evaluate(async path=>{
  const {api}=await import('/src/api.ts');(window as any).idleChecks=[];(window as any).allowExpiry=false;(window as any).closedIdle=[];
  api.terminalOpen=async()=>({id:'idle-session',path,shell:'/bin/zsh'});api.terminalRead=async()=>({data:[],dropped:false,exited:false});api.terminalWrite=async()=>{};api.terminalResize=async()=>{};
  api.terminalClose=async(_membership,id)=>{(window as any).closedIdle.push(id);};
  api.terminalExpireIdle=async(_membership,_id,minutes)=>{(window as any).idleChecks.push(minutes);return (window as any).allowExpiry;};
 },repository);
 await page.clock.install();await page.locator('.terminal-toggle').click();await expect(page.locator('.terminal-context')).toContainText(repository);
 await page.getByRole('button',{name:'Hide terminal',exact:true}).click();await page.clock.runFor(16000);
 expect(await page.evaluate(()=>(window as any).idleChecks)).toEqual([30]);await expect(page.locator('.repository-terminal')).toHaveCount(1);
 await page.evaluate(()=>{(window as any).allowExpiry=true;});await page.clock.runFor(16000);
 await expect(page.locator('.repository-terminal')).toHaveCount(0);await expect(page.getByRole('status').filter({hasText:'Terminal session closed after inactivity.'})).toBeVisible();
 await expect.poll(()=>page.evaluate(()=>(window as any).closedIdle)).toEqual(['idle-session']);
});

test('visible terminal follows repository selection and reuses each repository session',async({page})=>{
 const second=join(folder,'terminal-second-repo');mkdirSync(second);git(second,['init','-b','main']);
 await connectRealCore(page,join(folder,'terminal-follow.json'));await page.goto('/');
 await page.getByLabel('Add an existing repository').fill(repository);await page.getByRole('button',{name:'Open',exact:true}).click();
 await page.evaluate(async paths=>{
  const {api}=await import('/src/api.ts');const opened:string[]=[];(window as any).followOpens=opened;
  api.terminalOpen=async id=>{opened.push(id);return{id:`follow-${opened.length}`,path:paths[opened.length-1],shell:'/bin/sh'};};
  api.terminalRead=async()=>({data:[],dropped:false,exited:false});api.terminalWrite=async()=>{};api.terminalResize=async()=>{};api.terminalClose=async()=>{};
 },[repository,second]);
 await page.locator('.terminal-toggle').click();await expect(page.locator('.terminal-context:visible')).toContainText(repository);
 await page.locator('.repo-picker').click();await page.getByLabel('Add an existing repository').fill(second);await page.getByRole('button',{name:'Open',exact:true}).click();
 await expect(page.locator('.repository-terminal')).toBeVisible();await expect(page.locator('.terminal-context:visible')).toContainText(second);
 await expect(page.locator('.repository-terminal header')).toContainText('terminal-second-repo');
 await page.locator('.repo-picker').click();await page.getByLabel('Add an existing repository').fill(repository);await page.getByRole('button',{name:'Open',exact:true}).click();
 await expect(page.locator('.terminal-context:visible')).toContainText(repository);
 expect(await page.evaluate(()=>(window as any).followOpens.length)).toBe(2);
});

test('submodule newer version review is separate from recorded restore and parent staging',async({page},testInfo)=>{
 test.setTimeout(180000);
 const source=join(folder,'newer-source'),repo=join(folder,'newer-parent');mkdirSync(source);mkdirSync(repo);
 git(source,['init','-b','main']);writeFileSync(join(source,'file.txt'),'first\n');git(source,['add','.']);git(source,['commit','-m','child first']);const first=git(source,['rev-parse','HEAD']);
 writeFileSync(join(source,'file.txt'),'newer\n');git(source,['commit','-am','child newer']);const newer=git(source,['rev-parse','HEAD']);
 git(repo,['init','-b','main']);git(repo,['-c','protocol.file.allow=always','submodule','add',source,'module']);const child=join(repo,'module');git(child,['switch','--detach',first]);git(repo,['add','.']);git(repo,['commit','-m','record child first']);
 writeFileSync(join(repo,'prepared.txt'),'keep staged\n');git(repo,['add','prepared.txt']);const index=readFileSync(join(repo,'.git/index'));
 await connectRealCore(page,join(folder,'newer-state.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();
 await page.getByRole('button',{name:'Manage submodule module',exact:true}).click();
 await page.getByRole('button',{name:'Review newer version…',exact:true}).click();
 const review=page.getByRole('region',{name:'Review submodule module',exact:true});
 await expect(review).toContainText('Update from cached remote branch');await expect(review).toContainText('refs/remotes/origin/main');await expect(review).toContainText(newer.slice(0,12));await expect(review).toContainText('stage the new pointer separately');
 await review.getByText('1 changed path',{exact:true}).click();await expect(review).toContainText('file.txt');
 expect(git(child,['rev-parse','HEAD'])).toBe(first);expect(readFileSync(join(repo,'.git/index'))).toEqual(index);
 await expect(review.getByRole('button',{name:'Update to reviewed commit',exact:true})).toBeEnabled();await expect(review.getByRole('button',{name:'Update to reviewed commit',exact:true})).toBeInViewport();await page.screenshot({path:testInfo.outputPath('submodule-newer-review.png')});
 await review.getByRole('button',{name:'Update to reviewed commit',exact:true}).click();
 // Wait for the real checkout and repository refresh, not merely the write click.
 // Windows runners can still be applying the reviewed submodule at 15 seconds.
 await expect(page.getByRole('button',{name:'Manage submodule module',exact:true})).toBeEnabled({timeout:45000});
 await expect(page.locator('.branch-submodule-state')).toContainText('Commit changed');
 expect(git(child,['rev-parse','HEAD'])).toBe(newer);expect(git(repo,['rev-parse',':module'])).toBe(first);expect(readFileSync(join(repo,'.git/index'))).toEqual(index);expect(git(repo,['show',':prepared.txt'])).toBe('keep staged');
});

test('submodule registration lifecycle adds and commits then removes registration while retaining child files',async({page},testInfo)=>{
 test.setTimeout(180000);const repo=join(folder,'registration-parent'),source=join(folder,'registration-source');
 for(const path of [repo,source]){mkdirSync(path);git(path,['init','-b','main']);writeFileSync(join(path,'file.txt'),'base\n');git(path,['add','.']);git(path,['commit','-m','Registration fixture']);}
 await connectRealCore(page,join(folder,'registration-ui.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();
 const group=page.getByRole('region',{name:'Branch submodules',exact:true});await group.getByRole('button',{name:'Add submodule…',exact:true}).click();let review=group.getByRole('region',{name:'Review submodule registration',exact:true});await review.getByLabel('Submodule folder',{exact:true}).fill('child');await review.getByLabel('Repository URL or local source',{exact:true}).fill(source);await review.getByRole('button',{name:'Review registration change',exact:true}).click();await expect(review).toContainText('Downloads the source default branch');expect(existsSync(join(repo,'child'))).toBe(false);await page.screenshot({path:testInfo.outputPath('submodule-add-review.png')});await review.getByRole('button',{name:'Add reviewed submodule',exact:true}).click();await expect(group.getByRole('button',{name:'Manage submodule child',exact:true})).toBeVisible();expect(git(repo,['ls-files','--stage','child'])).toMatch(/^160000 /);
 await page.locator('.working-row').click();const working=page.getByRole('complementary',{name:'Working changes',exact:true});await working.getByLabel('Summary',{exact:true}).fill('Add child registration');await working.getByRole('button',{name:'Review commit',exact:true}).click();await expect(working.getByRole('button',{name:'Commit staged changes',exact:true})).toBeEnabled();await working.getByRole('button',{name:'Commit staged changes',exact:true}).click();await expect.poll(()=>git(repo,['log','-1','--format=%s'])).toBe('Add child registration');
 writeFileSync(join(repo,'child/file.txt'),'keep child work\n');await group.getByRole('button',{name:'Manage submodule child',exact:true}).click();await group.getByRole('button',{name:'Remove registration…',exact:true}).click();review=group.getByRole('region',{name:'Review submodule registration',exact:true});await review.getByRole('button',{name:'Review registration change',exact:true}).click();await expect(review).toContainText('Child files, local commits and retained Git metadata stay on disk');await page.screenshot({path:testInfo.outputPath('submodule-remove-review.png')});await review.getByRole('button',{name:'Remove registration and keep files',exact:true}).click();await expect.poll(()=>git(repo,['ls-files','--','child'])).toBe('');expect(readFileSync(join(repo,'child/file.txt'),'utf8')).toBe('keep child work\n');
});

test('moved worktree repair keeps local edits and reconnects the registered folder',async({page},testInfo)=>{
 const repo=join(folder,'reattach-parent'),old=join(folder,'reattach-old'),moved=join(folder,'reattach-moved');mkdirSync(repo);git(repo,['init','-b','main']);writeFileSync(join(repo,'file.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Reattach fixture']);git(repo,['worktree','add','-b','side',old]);writeFileSync(join(old,'file.txt'),'keep moved work\n');renameSync(old,moved);
 await connectRealCore(page,join(folder,'reattach-ui.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await expect(page.locator('.commit-row')).toHaveCount(1);await expect(page.locator('.repo-picker')).toBeEnabled();await page.keyboard.press('Control+o');const entry=page.locator('.worktree-entry').filter({has:page.locator('small',{hasText:pathLabel(old)})});await entry.getByText('Worktree metadata',{exact:true}).click();await entry.getByLabel('Moved checkout folder',{exact:true}).fill(realpathSync(moved));await entry.getByRole('button',{name:'Reattach moved worktree…',exact:true}).click();await expect(entry).toContainText('Reattaches the original moved checkout');await page.screenshot({path:testInfo.outputPath('worktree-reattach-review.png')});await entry.getByRole('button',{name:'Apply metadata change',exact:true}).click();await expect.poll(()=>git(repo,['worktree','list','--porcelain'])).toMatch(pathLabel(moved));expect(readFileSync(join(moved,'file.txt'),'utf8')).toBe('keep moved work\n');expect(git(moved,['symbolic-ref','--short','HEAD'])).toBe('side');expect(existsSync(old)).toBe(false);
});

test('follow file renames opens the exact historical filename without checkout',async({page},testInfo)=>{
 const repo=join(folder,'follow-history');mkdirSync(repo);git(repo,['init','-b','main']);writeFileSync(join(repo,'old.txt'),'original\n');git(repo,['add','.']);git(repo,['commit','-m','Historical original']);const old=git(repo,['rev-parse','HEAD']);git(repo,['mv','old.txt','new.txt']);git(repo,['commit','-m','Rename document']);writeFileSync(join(repo,'new.txt'),'latest\n');git(repo,['commit','-am','Edit renamed document']);const tip=git(repo,['rev-parse','HEAD']);
 await connectRealCore(page,join(folder,'follow-ui.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await expect(page.locator('.commit-row')).toHaveCount(3);
 await page.getByRole('button',{name:'Search commits…',exact:true}).click();await page.getByLabel('Search mode',{exact:true}).selectOption('follow');await page.getByLabel('File path at revision',{exact:true}).fill('new.txt');await page.getByRole('button',{name:'Search',exact:true}).click();const hit=page.locator('.commit-search-result').filter({hasText:'Historical original'});await expect(hit).toContainText('old.txt');await hit.click();await expect(page.locator(`#commit-${old}`)).toHaveClass(/selected/);await expect(page.locator('.commit-diff-dock')).toContainText('old.txt');await page.screenshot({path:testInfo.outputPath('follow-renames.png')});expect(git(repo,['rev-parse','HEAD'])).toBe(tip);expect(readFileSync(join(repo,'new.txt'),'utf8')).toBe('latest\n');
});

test('registration staging pairs the manifest and gitlink and preserves unrelated staging',async({page},testInfo)=>{
 const source=join(folder,'index-child'),repo=join(folder,'index-parent');for(const p of [source,repo]){mkdirSync(p);git(p,['init','-b','main']);writeFileSync(join(p,'file.txt'),'base\n');git(p,['add','.']);git(p,['commit','-m','Registration fixture']);}
 git(repo,['-c','protocol.file.allow=always','submodule','add',source,'child']);writeFileSync(join(repo,'other.txt'),'keep staged\n');git(repo,['add','other.txt']);
 await connectRealCore(page,join(folder,'registration-index-ui.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await expect(page.locator('.commit-row')).toHaveCount(1);await page.locator('.working-row').click();await page.getByRole('button',{name:'Unstage submodule pointer',exact:true}).click();let review=page.getByRole('region',{name:'Review submodule registration',exact:true});await review.getByRole('button',{name:'Review registration change',exact:true}).click();await expect(review).toContainText('entire .gitmodules');await review.getByRole('button',{name:'Unstage registration',exact:true}).click();await expect.poll(()=>git(repo,['ls-files','.gitmodules','child'])).toBe('');expect(git(repo,['show',':other.txt'])).toBe('keep staged');
 await page.getByRole('region',{name:'Unstaged files',exact:true}).getByRole('button').filter({hasText:'.gitmodules'}).click();await page.locator('.working-submodule').getByRole('button',{name:'Stage registration…',exact:true}).click();review=page.getByRole('region',{name:'Review submodule registration',exact:true});await expect(review.getByLabel('Submodule folder',{exact:true})).toHaveCount(0);await review.getByText('Manifest staging change',{exact:true}).click();await expect(review).toContainText('submodule');await page.screenshot({path:testInfo.outputPath('registration-staging.png')});await review.getByRole('button',{name:'Stage registration',exact:true}).click();await expect.poll(()=>git(repo,['ls-files','child'])).toBe('child');expect(git(repo,['show',':other.txt'])).toBe('keep staged');
});

test('missing worktree prune archives only the selected registration among multiple missing checkouts',async({page},testInfo)=>{
 const repo=join(folder,'prune-ui-parent'),missing=join(folder,'prune-ui-missing');mkdirSync(repo);git(repo,['init','-b','main']);writeFileSync(join(repo,'file.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Prune fixture']);git(repo,['worktree','add','-b','side',missing]);const tip=git(repo,['rev-parse','side']);const other=join(folder,'prune-ui-other');git(repo,['worktree','add','-b','other-missing',other]);rmSync(other,{recursive:true});rmSync(missing,{recursive:true});
 await connectRealCore(page,join(folder,'prune-ui.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await expect(page.locator('.commit-row')).toHaveCount(1);await expect(page.locator('.repo-picker')).toBeEnabled();await page.keyboard.press('Control+o');const entry=page.locator('.worktree-entry').filter({has:page.locator('small',{hasText:'prune-ui-missing'})});await entry.getByText('Worktree metadata',{exact:true}).click();await entry.getByRole('button',{name:'Prune missing worktree metadata…',exact:true}).click();await expect(entry).toContainText('Git metadata is archived first');await page.screenshot({path:testInfo.outputPath('prune-missing-worktree.png')});await entry.getByRole('button',{name:'Apply metadata change',exact:true}).click();await expect.poll(()=>git(repo,['worktree','list','--porcelain'])).not.toMatch(pathLabel(missing));expect(git(repo,['rev-parse','side'])).toBe(tip);expect(git(repo,['worktree','list','--porcelain'])).toMatch(pathLabel(other));await expect(entry).toHaveCount(0);
});

test('graph rebase recreates two-parent merges and retains the target and other local branches',async({page},testInfo)=>{
 test.setTimeout(120000);
 const repo=join(folder,'merge-rebase-ui');mkdirSync(repo);git(repo,['init','-b','main']);writeFileSync(join(repo,'base.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Base']);const base=git(repo,['rev-parse','HEAD']);git(repo,['checkout','-b','feature']);writeFileSync(join(repo,'feature.txt'),'feature\n');git(repo,['add','.']);git(repo,['commit','-m','Feature']);git(repo,['checkout','-b','side',base]);writeFileSync(join(repo,'side.txt'),'side\n');git(repo,['add','.']);git(repo,['commit','-m','Side']);const side=git(repo,['rev-parse','HEAD']);git(repo,['checkout','feature']);git(repo,['merge','--no-ff','side','-m','Merge side']);git(repo,['checkout','main']);writeFileSync(join(repo,'target.txt'),'target\n');git(repo,['add','.']);git(repo,['commit','-m','Target']);const target=git(repo,['rev-parse','HEAD']);git(repo,['checkout','feature']);
 await connectRealCore(page,join(folder,'topology-rebase-ui.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.locator(`#commit-${target}`).click({button:'right'});await page.getByRole('menuitem',{name:'Rebase feature onto this commit…',exact:true}).click();await expect(page.locator('.merge-start-review')).toContainText('Preserves reviewed merge topology');await page.getByRole('checkbox',{name:'I understand rebase changes commit IDs; shared history needs coordination.',exact:true}).check();await expect(page.getByRole('button',{name:'Start rebase',exact:true})).toBeEnabled();await page.screenshot({path:testInfo.outputPath('topology-rebase-review.png')});await page.getByRole('button',{name:'Start rebase',exact:true}).click();
 // Windows native Git can still be replaying at the default read deadline.
 // Use the existing write-operation budget, retaining every topology check.
 await expect.poll(()=>{const parents=git(repo,['rev-list','--parents','-n','1','HEAD']).split(/\s+/);return parents.length===3&&parents[2]!==side&&git(repo,['branch','--show-current'])==='feature';},{timeout:45000}).toBe(true);expect(git(repo,['rev-list','--parents','-n','1','HEAD']).split(/\s+/)).toHaveLength(3);expect(git(repo,['rev-parse','main'])).toBe(target);expect(git(repo,['rev-parse','side'])).toBe(side);expect(git(repo,['status','--porcelain'])).toBe('');
});

test('branch comparison displays registered gitlink ancestry and opens the matching child commit',async({page},testInfo)=>{
 const source=join(folder,'dependency-source'),repo=join(folder,'dependency-parent');for(const p of [source,repo]){mkdirSync(p);git(p,['init','-b','main']);writeFileSync(join(p,'base.txt'),'base\n');git(p,['add','.']);git(p,['commit','-m','Dependency base']);git(p,['checkout','-b','develop']);writeFileSync(join(p,'feature.txt'),'feature\n');git(p,['add','.']);git(p,['commit','-m','Dependency feature']);}
 git(repo,['-c','protocol.file.allow=always','submodule','add',source,'library']);git(repo,['commit','-m','Pin child']);git(repo,['branch','release','HEAD']);const child=join(repo,'library');git(child,['checkout','main']);const wanted=git(child,['rev-parse','HEAD']);git(repo,['add','library']);git(repo,['commit','-m','Select older child']);const tip=git(repo,['rev-parse','HEAD']);
 await connectRealCore(page,join(folder,'dependencies-ui.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(child);await page.getByRole('button',{name:'Open',exact:true}).click();await expect(page.locator('.commit-row')).toHaveCount(2);await expect(page.locator('.repo-picker')).toBeEnabled();await page.keyboard.press('Control+o');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await expect(page.locator('.commit-row')).toHaveCount(4);
 await page.getByRole('button',{name:'Search commits…',exact:true}).click();await page.getByLabel('Search mode',{exact:true}).selectOption('compare');await page.getByRole('button',{name:'Search',exact:true}).click();await page.getByText('Gitlink dependency evidence',{exact:false}).click();const dep=page.locator('.dependency-evidence');await expect(dep).toContainText('library');await expect(dep).toContainText('Dependency rollback');await expect(dep).toContainText(wanted.slice(0,12));await page.screenshot({path:testInfo.outputPath('gitlink-dependency-evidence.png')});await dep.getByRole('button',{name:'Inspect dependency commit · library',exact:true}).click();await expect(page.locator(`#commit-${wanted}`)).toHaveClass(/selected/);expect(git(repo,['rev-parse','HEAD'])).toBe(tip);expect(git(repo,['status','--porcelain'])).toBe('');
});


test('lock failures open recovery immediately and refresh after one confirmation without retrying the write',async({page})=>{
 const repo=join(folder,'lock-dialog-ui');mkdirSync(repo);git(repo,['init','-b','main']);writeFileSync(join(repo,'file.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','base']);writeFileSync(join(repo,'file.txt'),'preserved work\n');
 const lock=join(repo,'.git/gitnova-operation.lock');const child=spawnSync(process.execPath,['-e','process.exit(0)']);expect(child.status).toBe(0);writeFileSync(lock,`GitNova pid=${child.pid}\n`);
 let writes=0;await connectRealCore(page,join(folder,'lock-dialog.json'),command=>{if(command==='change_index')writes++;});await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.locator('.working-row').click();
 await page.getByLabel('Summary',{exact:true}).fill('Keep this draft');await page.locator('.unstaged-group .file-stage-action').click();
 const dialog=page.getByRole('dialog',{name:'Repository is locked',exact:true});await expect(dialog).toBeVisible();await expect(dialog.getByRole('button',{name:'Recover and refresh',exact:true})).toBeEnabled();
 await dialog.getByRole('button',{name:'Recover and refresh',exact:true}).click();await expect(dialog).toBeHidden();await expect(page.locator('.error-banner')).toHaveCount(0);await expect(page.getByLabel('Summary',{exact:true})).toHaveValue('Keep this draft');expect(existsSync(lock)).toBe(false);expect(git(repo,['diff','--cached','--name-only'])).toBe('');expect(writes).toBe(1);expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('preserved work\n');
 writeFileSync(lock,`GitNova pid=${process.pid}\n`);await page.locator('.unstaged-group .file-stage-action').click();await expect(dialog).toBeVisible();await expect(dialog).toContainText('still running');await expect(dialog.getByRole('button',{name:'Recover and refresh',exact:true})).toBeDisabled();await dialog.getByRole('button',{name:'Close',exact:true}).click();expect(existsSync(lock)).toBe(true);
 writeFileSync(lock,`GitNova pid=${child.pid}\n`);await page.getByRole('button',{name:'Stash…',exact:true}).click();await page.getByRole('button',{name:'Stash on main',exact:true}).click();await expect(dialog).toBeVisible();await expect(dialog.getByRole('button',{name:'Recover and refresh',exact:true})).toBeEnabled();await dialog.getByRole('button',{name:'Recover and refresh',exact:true}).click();await expect(dialog).toBeHidden();await expect(page.locator('.error-banner')).toHaveCount(0);await expect(page.locator('.stash-controls .inline-error')).toHaveCount(0);expect(git(repo,['stash','list'])).toBe('');expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('preserved work\n');
});

test('stale lock recovery reviews ownership archives only the old lock and refuses a live owner',async({page})=>{
 const repo=join(folder,'stale-lock-ui');mkdirSync(repo);git(repo,['init','-b','main']);writeFileSync(join(repo,'file.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Recovery fixture']);writeFileSync(join(repo,'file.txt'),'staged\n');git(repo,['add','file.txt']);writeFileSync(join(repo,'file.txt'),'working\n');
 const lock=join(repo,'.git/gitnova-operation.lock');const child=spawnSync(process.execPath,['-e','process.exit(0)']);expect(child.status).toBe(0);const contents=`GitNova pid=${child.pid}\n`;writeFileSync(lock,contents);const index=readFileSync(join(repo,'.git/index')),head=git(repo,['rev-parse','HEAD']);
 await connectRealCore(page,join(folder,'stale-lock-ui.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.locator('.working-row').click();await page.getByText('Recent activity & recovery',{exact:true}).click();await page.getByRole('button',{name:'Recover stale lock…',exact:true}).click();const review=page.getByRole('region',{name:'Review stale lock recovery',exact:true});await expect(review).toContainText('Previous owner PID');await expect(review.getByRole('button',{name:'Archive stale lock',exact:true})).toBeEnabled();expect(readFileSync(lock,'utf8')).toBe(contents);await review.getByRole('button',{name:'Archive stale lock',exact:true}).click();await expect(page.locator('.stale-lock-recovery')).toContainText('Stale lock archived.');expect(existsSync(lock)).toBe(false);expect(readFileSync(join(repo,'.git/index'))).toEqual(index);expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('working\n');expect(git(repo,['rev-parse','HEAD'])).toBe(head);
 writeFileSync(lock,`GitNova pid=${process.pid}\n`);await page.getByRole('button',{name:'Recover stale lock…',exact:true}).click();await expect(review).toContainText('still running');await expect(review.getByRole('button',{name:'Archive stale lock',exact:true})).toBeDisabled();expect(existsSync(lock)).toBe(true);
});

test('interactive graph replay can fix an invalid plan and combine commits without changing the target',async({page})=>{
 const repo=join(folder,'interactive-ui');mkdirSync(repo);git(repo,['init','-b','main']);writeFileSync(join(repo,'base'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','base']);git(repo,['checkout','-b','feature']);const commits:string[]=[];for(const name of ['first','second']){writeFileSync(join(repo,name),`${name}\n`);git(repo,['add',name]);git(repo,['commit','-m',name]);commits.push(git(repo,['rev-parse','HEAD']));}git(repo,['checkout','main']);writeFileSync(join(repo,'target'),'target\n');git(repo,['add','target']);git(repo,['commit','-m','target']);const target=git(repo,['rev-parse','HEAD']);git(repo,['checkout','feature']);
 await connectRealCore(page,join(folder,'interactive-ui.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.locator(`#commit-${target}`).click({button:'right'});await page.getByRole('menuitem',{name:'Rebase feature onto this commit…',exact:true}).click();await page.getByRole('button',{name:'Customize linear replay…',exact:true}).click();await expect(page.locator('.replay-step')).toHaveCount(2);const first=page.getByLabel(`Replay action for ${commits[0].slice(0,8)}`,{exact:true});await first.selectOption('fixup');await expect(page.getByRole('alert')).toContainText('Fixup needs an earlier kept commit.');await expect(first).toBeVisible();await first.selectOption('pick');await expect(first).toHaveValue('pick');await expect(page.getByRole('alert')).toHaveCount(0);await page.getByLabel(`Replay action for ${commits[1].slice(0,8)}`,{exact:true}).selectOption('fixup');await page.getByRole('checkbox',{name:'I understand rebase changes commit IDs; shared history needs coordination.',exact:true}).check();const start=page.getByRole('button',{name:'Start rebase',exact:true});await expect(start).toBeEnabled();await start.click();await expect.poll(()=>git(repo,['rev-list','--count',`${target}..HEAD`])).toBe('1');expect(git(repo,['rev-parse','main'])).toBe(target);expect(git(repo,['show','-s','--format=%s','HEAD'])).toBe('first');expect(readFileSync(join(repo,'second'),'utf8')).toBe('second\n');
});

test('reviewed worktree move updates the existing workspace location without moving its branch',async({page})=>{
 const repo=join(folder,'move-ui-parent'),linked=join(folder,'move-ui-source'),destination=join(folder,'move-ui-target');mkdirSync(repo);git(repo,['init','-b','main']);writeFileSync(join(repo,'file'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','move fixture']);git(repo,['worktree','add','-b','side',linked]);const tip=git(repo,['rev-parse','side']);
 await connectRealCore(page,join(folder,'move-ui.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await expect(page.locator('.repo-picker')).toBeEnabled();await page.keyboard.press('Control+o');const entry=page.locator('.worktree-entry').filter({has:page.locator('small',{hasText:'move-ui-source'})});await entry.getByText('Worktree metadata',{exact:true}).click();await entry.getByLabel('New worktree folder',{exact:true}).fill(destination);await entry.getByRole('button',{name:'Move linked worktree…',exact:true}).click();await expect(entry.getByRole('region',{name:'Review worktree metadata',exact:true})).toContainText(pathLabel(destination));await entry.getByRole('button',{name:'Move reviewed worktree',exact:true}).click();await expect.poll(()=>existsSync(destination)).toBe(true);expect(existsSync(linked)).toBe(false);expect(git(repo,['rev-parse','side'])).toBe(tip);expect(readFileSync(join(destination,'file'),'utf8')).toBe('base\n');
});

test('committed line attribution and root package evidence navigate historical context without checkout',async({page})=>{
 const root=join(folder,'line-app'),lib=join(folder,'registered-library');for(const repo of [root,lib]){mkdirSync(repo);git(repo,['init','-b','main']);}
 writeFileSync(join(lib,'package.json'),JSON.stringify({name:'@fixture/lib',version:'2.1.0'}));git(lib,['add','.']);git(lib,['commit','-m','library package']);
 writeFileSync(join(root,'code.txt'),'first line\n');writeFileSync(join(root,'package.json'),JSON.stringify({name:'@fixture/app',version:'1.0.0',dependencies:{'@fixture/lib':'^1'}}));git(root,['add','.']);git(root,['commit','-m','attribution base']);const base=git(root,['rev-parse','HEAD']);git(root,['branch','release']);git(root,['checkout','-b','develop']);git(root,['mv','code.txt','renamed file.txt']);writeFileSync(join(root,'renamed file.txt'),'first line\nnew\n');writeFileSync(join(root,'package.json'),JSON.stringify({name:'@fixture/app',version:'2.0.0',dependencies:{'@fixture/lib':'^2'}}));git(root,['add','.']);git(root,['commit','-m','package and renamed line']);const tip=git(root,['rev-parse','HEAD']);writeFileSync(join(root,'renamed file.txt'),'private working draft\n');const index=readFileSync(join(root,'.git/index'));
 await connectRealCore(page,join(folder,'line-package.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(lib);await page.getByRole('button',{name:'Open',exact:true}).click();await addSearchRepo(page,root);
 await expect(page.getByRole('button',{name:'Search commits…',exact:true})).toBeEnabled();await page.keyboard.press('ControlOrMeta+k');const search=page.getByRole('region',{name:'Commit search',exact:true});await search.getByLabel('Search mode',{exact:true}).selectOption('blame');await expect(search.getByLabel('Commit search scope',{exact:true})).toBeDisabled();await search.getByLabel('File path at revision',{exact:true}).fill('renamed file.txt');await search.getByLabel('End line',{exact:true}).fill('2');await search.getByRole('button',{name:'Search',exact:true}).click();await expect(search.locator('.blame-lines button')).toHaveCount(2);await expect(search.locator('.blame-lines')).toContainText('first line');await expect(search.locator('.blame-lines')).not.toContainText('private working draft');await search.locator('.blame-lines button').last().click();await expect(search).toBeHidden();await expect(page.locator('.dock-file-heading')).toContainText('renamed file.txt');await expect(page.locator('.commit-inspector')).toContainText(tip.slice(0,8));await page.keyboard.press('ControlOrMeta+k');await search.getByRole('button',{name:'Search',exact:true}).click();await expect(search.locator('.blame-lines button')).toHaveCount(2);await search.locator('.blame-lines button').first().click();await expect(search).toBeHidden();await expect(page.locator('.dock-file-heading')).toContainText('code.txt');await expect(page.locator('.commit-inspector')).toContainText(base.slice(0,8));
 await page.keyboard.press('ControlOrMeta+k');await search.getByLabel('Search mode',{exact:true}).selectOption('compare');await search.getByRole('button',{name:'Search',exact:true}).click();const packageEvidence=search.locator('details').filter({has:page.getByText('Root package manifest evidence',{exact:true})});await expect(packageEvidence).toBeVisible();await packageEvidence.locator('summary').click();await expect(packageEvidence).toContainText('2.0.0');await expect(packageEvidence).toContainText('^2 → ^1');await expect(packageEvidence).toContainText('2.1.0');await packageEvidence.getByRole('button').click();await expect(search).toBeHidden();await expect(page.locator('.repo-picker')).toContainText('registered-library');expect(git(root,['rev-parse','HEAD'])).toBe(tip);expect(readFileSync(join(root,'.git/index'))).toEqual(index);expect(readFileSync(join(root,'renamed file.txt'),'utf8')).toBe('private working draft\n');
});


test('footer edits repository commit identity in Settings without rewriting history or changing another repo',async({page})=>{
 await connectRealCore(page,join(folder,'footer-identity.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repository);await page.getByRole('button',{name:'Open',exact:true}).click();
 const head=git(repository,['rev-parse','HEAD']);const otherName=git(other,['config','user.name']);const before=git(repository,['status','--porcelain']);
 const footer=page.getByRole('button',{name:'Edit repository commit identity',exact:true});await expect(footer).toContainText('GitNova Test');await footer.click();
 const settings=page.getByRole('dialog',{name:'Settings',exact:true});const form=settings.getByRole('form',{name:'Repository commit identity',exact:true});
 await expect(settings.getByRole('tab',{name:'General',exact:true})).toHaveAttribute('aria-selected','true');await expect(form.getByLabel('Commit name',{exact:true})).toBeFocused();
 await form.getByLabel('Commit name',{exact:true}).fill('Personal Developer');await form.getByLabel('Commit email',{exact:true}).fill('personal@example.invalid');await form.getByRole('button',{name:'Save for this repository',exact:true}).click();await expect(form).toContainText('Repository commit identity saved.');
 await settings.getByRole('button',{name:'Close settings',exact:true}).click();await expect(footer).toContainText('Personal Developer <personal@example.invalid>');await expect(footer).toBeFocused();
 expect(git(repository,['config','--local','user.name'])).toBe('Personal Developer');expect(git(repository,['config','--local','user.email'])).toBe('personal@example.invalid');expect(git(other,['config','user.name'])).toBe(otherName);expect(git(repository,['rev-parse','HEAD'])).toBe(head);expect(git(repository,['status','--porcelain'])).toBe(before);
 await footer.click();await expect(form.getByLabel('Commit name',{exact:true})).toHaveValue('Personal Developer');await settings.getByRole('button',{name:'Close settings',exact:true}).click();
});

test('edit file from historical commit saves current working text and preserves drafts, staging and history', async ({page},testInfo)=>{
  const repo=join(folder,'file-editor');mkdirSync(repo);git(repo,['init','-b','main']);
  writeFileSync(join(repo,'file.txt'),'historical version\n');git(repo,['add','.']);git(repo,['commit','-m','Historical file']);
  writeFileSync(join(repo,'file.txt'),'current version\n');git(repo,['add','.']);git(repo,['commit','-m','Current file']);
  writeFileSync(join(repo,'file.txt'),'staged version\n');git(repo,['add','file.txt']);writeFileSync(join(repo,'file.txt'),'current working version\n');
  const head=git(repo,['rev-parse','HEAD']);const index=git(repo,['write-tree']);
  await connectRealCore(page,join(folder,'file-editor.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();
  await page.locator('.commit-row').filter({hasText:'Historical file'}).click();
  await page.getByRole('button',{name:'Edit file',exact:true}).click();
  const editor=page.getByRole('region',{name:'Edit current working file',exact:true});const text=editor.getByRole('textbox',{name:'Edit current file content',exact:true});
  await expect(text).toHaveValue('current working version\n');await page.locator('.commit-diff-dock').screenshot({path:testInfo.outputPath('current-file-editor.png')});await text.fill('my draft\n');
  await editor.getByRole('button',{name:'Back to diff',exact:true}).click();await page.getByRole('button',{name:'Resume file edit',exact:true}).click();await expect(text).toHaveValue('my draft\n');
  await page.locator('.commit-row').filter({hasText:'Current file'}).click();await page.locator('.commit-row').filter({hasText:'Historical file'}).click();await page.getByRole('button',{name:'Resume file edit',exact:true}).click();await expect(text).toHaveValue('my draft\n');
  writeFileSync(join(repo,'file.txt'),'external version\n');await editor.getByRole('button',{name:'Save working file',exact:true}).click();
  await expect(editor.getByRole('alert')).toContainText('changed');await expect(text).toHaveValue('my draft\n');expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('external version\n');
  await editor.getByRole('button',{name:'Review updated file and keep my draft',exact:true}).click();await expect(editor.locator('.working-editor-columns > div:first-child pre')).toHaveText('external version\n');await expect(text).toHaveValue('my draft\n');
  await editor.getByRole('button',{name:'Save working file',exact:true}).click();await expect(editor).toHaveCount(0);
  expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('my draft\n');expect(git(repo,['rev-parse','HEAD'])).toBe(head);expect(git(repo,['write-tree'])).toBe(index);
  await page.getByRole('button',{name:'Edit file',exact:true}).click();await expect(text).toHaveValue('my draft\n');await text.fill('cancelled draft\n');await editor.getByRole('button',{name:'Discard editor draft',exact:true}).click();expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('my draft\n');
});

test('graph shows outgoing and incoming MR badges with explicit direction and refreshes closed requests',async({page},testInfo)=>{
  const repo=join(folder,'branch-requests');mkdirSync(repo);git(repo,['init','-b','release']);writeFileSync(join(repo,'file.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Release base']);const base=git(repo,['rev-parse','HEAD']);
  git(repo,['switch','-c','feature/ready']);writeFileSync(join(repo,'file.txt'),'feature\n');git(repo,['commit','-am','Feature ready']);const feature=git(repo,['rev-parse','HEAD']);git(repo,['switch','release']);
  git(repo,['remote','add','origin','https://git.example/team/project.git']);git(repo,['update-ref','refs/remotes/origin/release',base]);git(repo,['update-ref','refs/remotes/origin/feature/ready',feature]);git(repo,['config','branch.release.remote','origin']);git(repo,['config','branch.release.merge','refs/heads/release']);
  const before=git(repo,['status','--porcelain']);let requestsOpen=true,reads=0;const opened:string[]=[];
  await connectRealCore(page,join(folder,'branch-requests.json'));
  await page.exposeBinding('openRequestsFixture',async(_source,command:string,args:any)=>{
    if(command==='open_ci_url'){opened.push(args.url);return null;}
    if(command==='ci_connection')return {remote:'origin',branch:'',oid:args.oid,provider:'gitlab',origin:'https://git.example'};
    if(command==='ci_summary'||command==='pipelines')return {oid:args.selection.oid,project:'team/project',origin:'https://git.example',runs:[],partial:false,checkedAt:Date.now()/1000};
    reads++;
    const row={number:12,title:'Prepare release',draft:false,url:'https://git.example/team/project/-/merge_requests/12',sourceBranch:'feature/ready',targetBranch:'release',sourceProjectId:'1'};
    return {provider:'gitlab',origin:'https://git.example',project:'team/project',projectId:'1',remote:'origin',requests:[...(requestsOpen?[row]:[]),{...row,number:13,draft:true,url:'https://git.example/team/project/-/merge_requests/13',sourceProjectId:'2',title:'Fork request'}],partial:false,checkedAt:Date.now()/1000};
  });
  await page.addInitScript(()=>{
    localStorage.setItem('gitnova.connections.v1',JSON.stringify([{id:'requests',label:'Test host',provider:'gitlab',origin:'https://git.example',enabled:true}]));
    const w=window as unknown as {openRequestsFixture:(c:string,a:unknown)=>Promise<unknown>;__TAURI_INTERNALS__:{invoke:(c:string,a:unknown)=>Promise<unknown>}};
    const invoke=w.__TAURI_INTERNALS__.invoke;w.__TAURI_INTERNALS__.invoke=(c,a)=>['branch_requests','ci_connection','ci_summary','pipelines','open_ci_url'].includes(c)?w.openRequestsFixture(c,a):invoke(c,a);
  });
  await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();
  const outgoing=page.locator('.branch-request-badge[data-request-direction=outgoing]');await expect(outgoing).toHaveCount(1);await expect(outgoing).toHaveAttribute('title',/feature\/ready → release/);
  const incoming=page.locator('.branch-request-badge[data-request-direction=incoming][data-request-numbers="12,13"]');await expect(incoming).toHaveCount(1);
  await page.screenshot({path:testInfo.outputPath('branch-mr-badges.png')});
  await outgoing.click();await expect(page.getByRole('menuitem',{name:'MR #12 · feature/ready → release',exact:true})).toBeVisible();await page.getByRole('menuitem',{name:'MR #12 · feature/ready → release',exact:true}).click();await expect(page.locator('.graph-actions')).toHaveCount(0);expect(opened).toEqual(['https://git.example/team/project/-/merge_requests/12']);
  const release=page.locator('.commit-row').filter({has:page.locator('[data-ref-name="refs/heads/release"]')});await release.focus();await page.keyboard.press('Shift+F10');await expect(page.getByRole('menuitem',{name:/MR #13.*From another repository.*feature\/ready → release/})).toBeVisible();await page.keyboard.press('Escape');
  expect(reads).toBe(1);await page.clock.install();await page.evaluate(()=>window.dispatchEvent(new Event('gitnova-write-completed')));await page.clock.fastForward(2000);expect(reads).toBe(1);requestsOpen=false;await page.evaluate(()=>window.dispatchEvent(new Event('gitnova-requests-changed')));await page.clock.fastForward(1000);await expect(outgoing).toHaveCount(0);await expect(page.locator('.branch-request-badge[data-request-direction=incoming][data-request-numbers="13"]')).toHaveCount(1);
  expect(git(repo,['rev-parse','HEAD'])).toBe(base);expect(git(repo,['status','--porcelain'])).toBe(before);expect(reads).toBe(2);
});

test('Clone opens Connections directly, checks the local SSH agent on request and preserves drafts',async({page},testInfo)=>{
 await connectRealCore(page,join(folder,'credential-drafts.json'));
 let checks=0;
 await page.exposeBinding('checkAgent',()=>++checks===1?{status:'empty',count:0}:{status:'ready',count:2});
 await page.addInitScript(()=>{
  const w=window as unknown as {checkAgent:()=>Promise<unknown>;__TAURI_INTERNALS__:{invoke:(c:string,a:unknown)=>Promise<unknown>}};
  const invoke=w.__TAURI_INTERNALS__.invoke;
  w.__TAURI_INTERNALS__.invoke=(c,a)=>c==='ssh_agent_status'?w.checkAgent():invoke(c,a);
 });
 await page.goto('/');
 await page.getByLabel('Add an existing repository').fill(repository);
 await page.getByRole('button',{name:'Open',exact:true}).click();
 await page.locator('.repo-picker').click();
 await page.locator('.clone-controls > summary').click();
 const controls=page.locator('.clone-controls'),source=controls.getByLabel('Repository URL or local source');
 await controls.getByLabel('New clone folder').fill(join(folder,'ssh-draft'));
 await source.fill('https://user:placeholder@git.example/team/project.git');
 await expect(controls.getByRole('button',{name:'Review clone'})).toBeDisabled();
 await expect(controls.locator('.git-access')).toContainText('Remove credentials');
 await source.fill('git@work:team/project.git');
 await expect(controls.getByRole('button',{name:'Review clone'})).toBeEnabled();
 const open=controls.getByRole('button',{name:'Manage connections…'});
 await open.click();
 const settings=page.locator('dialog[aria-labelledby="settings-title"]');
 await expect(settings.getByRole('tab',{name:'Connections'})).toHaveAttribute('aria-selected','true');
 expect(checks).toBe(0);
 const check=settings.getByRole('button',{name:'Check SSH agent'});
 await check.click();await expect(settings).toContainText('The agent has no keys.');
 await check.click();await expect(settings).toContainText('Keys in agent: 2.');
 await settings.getByRole('button',{name:'Add connection'}).click();
 await settings.getByLabel('Git provider').selectOption('github');
 const host=settings.getByLabel('Git host HTTPS address');
 await expect(host).toHaveValue('https://github.com');
 await host.fill('https://gitlab.com');
 await settings.getByRole('button',{name:'Connect with token…'}).click();
 await expect(settings.getByRole('alert')).toContainText('Choose the provider that matches this host.');
 await host.fill('https://company.example/base');
 await settings.getByRole('tab',{name:'General'}).click();
 await settings.getByLabel('Language',{exact:true}).selectOption('th');
 await settings.locator('#settings-tab-connections').click();
 await expect(settings.locator('#connection-origin')).toHaveValue('https://company.example/base');
 await expect(settings).toContainText('เชื่อมต่อด้วยโทเคน');
 await settings.screenshot({path:testInfo.outputPath('connections-th.png')});
 await page.keyboard.press('Escape');
 await expect(controls.locator('#clone-source')).toHaveValue('git@work:team/project.git');
 await expect(controls.locator('#clone-destination')).toHaveValue(join(folder,'ssh-draft'));
 await expect(controls.locator('.repository-account button')).toBeFocused();
 expect(checks).toBe(2);
});

test('clone browses connected repositories with five rows, search and source selection without cloning',async({page},testInfo)=>{
  let reads=0;
  await connectRealCore(page,join(folder,'repository-browser.json'));
  await page.exposeBinding('repositoriesFixture',async(_source,args:{profile:{origin:string};page:number})=>{
    reads++;expect(args.profile.origin).toBe('https://git.example');expect([1,2]).toContain(args.page);
    return {repositories:Array.from({length:args.page===1?100:7},(_,index)=>{const i=(args.page-1)*100+index;return {project:`team/library-${i}`,cloneUrl:`https://git.example/team/library-${i}.git`,sshUrl:i===106?'ssh://git@git.example:2222/team/library-106.git':undefined,private:i%2===0};}),hasMore:args.page===1};
  });
  await page.addInitScript(()=>{
    localStorage.setItem('gitnova.connections.v1',JSON.stringify([{id:'browse',label:'Fixture host',provider:'gitlab',origin:'https://git.example',enabled:true}]));
    const w=window as unknown as {repositoriesFixture:(a:unknown)=>Promise<unknown>;__TAURI_INTERNALS__:{invoke:(c:string,a:unknown)=>Promise<unknown>}};
    const invoke=w.__TAURI_INTERNALS__.invoke;w.__TAURI_INTERNALS__.invoke=(c,a)=>c==='hosted_repositories'?w.repositoriesFixture(a):invoke(c,a);
  });
  await page.goto('/');expect(reads).toBe(0);await page.locator('.clone-controls > summary').click();
  const controls=page.locator('.clone-controls'),browser=controls.locator('.repository-browser');
  await browser.getByLabel('Connection / account',{exact:true}).selectOption('browse');await expect(browser.locator('.repository-browser-row')).toHaveCount(5);expect(reads).toBe(1);
  await browser.getByRole('button',{name:'Next',exact:true}).click();await expect(browser.locator('.repository-browser-row')).toHaveCount(5);await browser.getByRole('button',{name:'Load more repositories',exact:true}).click();await expect(browser).toContainText('107');
  await controls.getByLabel('New clone folder',{exact:true}).fill(join(folder,'not-cloned'));
  await browser.getByLabel('Search loaded repositories',{exact:true}).fill('library-106');await expect(browser.locator('.repository-browser-row')).toHaveCount(1);await browser.locator('.repository-browser-row').click();
  await expect(controls.getByLabel('Repository URL or local source',{exact:true})).toHaveValue('https://git.example/team/library-106.git');await expect(controls.getByLabel('New clone folder',{exact:true})).toHaveValue(join(folder,'not-cloned'));expect(existsSync(join(folder,'not-cloned'))).toBe(false);
  await browser.getByRole('button',{name:'Use SSH for team/library-106'}).click();
  await expect(controls.getByLabel('Repository URL or local source')).toHaveValue('ssh://git@git.example:2222/team/library-106.git');
  await expect(controls.locator('.git-access')).toContainText('~/.ssh/config');
  await expect(controls.getByLabel('New clone folder')).toHaveValue(join(folder,'not-cloned'));
  await controls.screenshot({path:testInfo.outputPath('repository-browser.png')});
  await controls.getByRole('button',{name:'Review clone'}).click();
  await expect(controls.locator('.clone-preview')).toContainText('ssh://git@git.example:2222/team/library-106.git');
  await controls.getByRole('button',{name:'Back',exact:true}).click();
  expect(existsSync(join(folder,'not-cloned'))).toBe(false);
  await page.locator('.clone-controls > summary').click();await page.locator('.clone-controls > summary').click();await browser.getByLabel('Connection / account',{exact:true}).selectOption('browse');await expect(browser.locator('.repository-browser-row')).toHaveCount(5);expect(reads).toBe(2);
});


test('untracked feature shows origin main comparison counts without changing Pull Push workflows',async({page},testInfo)=>{
  test.setTimeout(120000);
  const repo=join(folder,'fallback-sync'),bare=join(folder,'fallback-sync.git'),writer=join(folder,'fallback-writer');mkdirSync(repo);git(repo,['init','-b','main']);git(folder,['init','--bare',bare]);writeFileSync(join(repo,'file.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Base']);git(repo,['remote','add','origin',bare]);git(repo,['push','-u','origin','main']);git(repo,['switch','-c','fix/display-counts']);git(repo,['commit','--allow-empty','-m','Local one']);const head=git(repo,['rev-parse','HEAD']);
  git(folder,['clone','--branch','main',bare,writer]);for(const message of ['Remote one','Remote two'])git(writer,['commit','--allow-empty','-m',message]);git(writer,['push','origin','main']);git(repo,['fetch','origin']);writeFileSync(join(repo,'file.txt'),'dirty work stays\n');
  await connectRealCore(page,join(folder,'fallback-sync.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await expect(page.locator('.branch-current')).toContainText('fix/display-counts');await expect(page.locator('.sync-pull .sync-count')).toHaveText('2');await expect(page.locator('.push-current .sync-count')).toHaveText('1');await expect(page.locator('.sync-pull .sync-count')).toHaveAttribute('title',/Display comparison only/);await expect(page.locator('.app-footer')).toContainText('No upstream');
  await page.screenshot({path:testInfo.outputPath('untracked-origin-main-counts.png')});await page.locator('.push-current').click();await expect(page.getByLabel('Destination branch',{exact:true})).toHaveValue('fix/display-counts');await expect(page.getByRole('checkbox',{name:'Set this destination as upstream after push',exact:true})).not.toBeChecked();await page.keyboard.press('Escape');
  await page.locator('.sync-pull').click();await expect(page.locator('.sync-review')).toContainText('origin/main → fix/display-counts');await expect(page.getByRole('button',{name:'Review working changes',exact:true})).toBeVisible();await expect(page.locator('.sync-review')).not.toContainText('Configure a remote upstream');await page.keyboard.press('Escape');
  git(writer,['commit','--allow-empty','-m','Remote three']);git(writer,['push','origin','main']);git(repo,['fetch','origin']);await expect(page.locator('.sync-pull .sync-count')).toHaveText('3');await expect(page.locator('.push-current .sync-count')).toHaveText('1');expect(git(repo,['rev-parse','HEAD'])).toBe(head);expect(git(repo,['for-each-ref','--format=%(upstream)','refs/heads/fix/display-counts'])).toBe('');expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('dirty work stays\n');
});

test('Pull comparison source on an untracked branch reviews and fast forwards without setting upstream',async({page},testInfo)=>{
  test.setTimeout(120000);
  const repo=join(folder,'fallback-pull'),bare=join(folder,'fallback-pull.git'),writer=join(folder,'fallback-pull-writer');mkdirSync(repo);git(repo,['init','-b','main']);git(folder,['init','--bare',bare]);writeFileSync(join(repo,'file.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Base']);git(repo,['remote','add','origin',bare]);git(repo,['push','-u','origin','main']);git(repo,['switch','-c','fix/pull-comparison']);
  git(folder,['clone','--branch','main',bare,writer]);writeFileSync(join(writer,'file.txt'),'incoming\n');git(writer,['commit','-am','Incoming']);git(writer,['push','origin','main']);git(repo,['fetch','origin']);const head=git(repo,['rev-parse','HEAD']),tip=git(writer,['rev-parse','HEAD']);
  await connectRealCore(page,join(folder,'fallback-pull.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await expect(page.locator('.sync-pull .sync-count')).toHaveText('1');await page.locator('.sync-pull').click();const review=page.locator('.sync-review');await expect(review).toContainText('origin/main → fix/pull-comparison');await expect(review.getByLabel('Merge method',{exact:true})).toHaveValue('fastForwardOnly');await expect(review.getByRole('button',{name:'Fast-forward branch',exact:true})).toBeEnabled();expect(git(repo,['rev-parse','HEAD'])).toBe(head);await review.getByRole('button',{name:'Fast-forward branch',exact:true}).click();await expect(review).toHaveCount(0);expect(git(repo,['rev-parse','HEAD'])).toBe(tip);expect(git(repo,['for-each-ref','--format=%(upstream)','refs/heads/fix/pull-comparison'])).toBe('');expect(git(repo,['branch','--show-current'])).toBe('fix/pull-comparison');await expect(page.locator('[data-ref-name="refs/heads/fix/pull-comparison"]')).toHaveAttribute('aria-current','true');await expect(page.locator('[data-ref-name="refs/heads/fix/pull-comparison"] .current-branch-marker')).toHaveText('HEAD');await expect(page.locator('[data-ref-name="refs/heads/main"] .current-branch-marker')).toHaveCount(0);expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('incoming\n');await expect(page.locator('.sync-pull .sync-count')).toHaveText('0');
  git(repo,['update-ref','refs/heads/main',tip]);
  const row=page.locator(`button#commit-${tip}`);await expect(row.locator('[data-ref-name="refs/heads/main"]')).toBeVisible();await expect(row.locator('.current-branch-marker')).toHaveCount(1);await expect(row.locator('[aria-current="true"]')).toHaveAttribute('data-ref-name','refs/heads/fix/pull-comparison');await expect(row.locator('.branch-tracking .in-sync').first()).toHaveText('=');await page.screenshot({path:testInfo.outputPath('shared-tip-current-branch.png')});
});

test('create branch journeys review stash or explicitly carry work and never apply the original action automatically',async({page})=>{
  test.setTimeout(150000);
  const repo=join(folder,'prepare-branch');mkdirSync(repo);git(repo,['init','-b','main']);writeFileSync(join(repo,'file.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Base']);const head=git(repo,['rev-parse','HEAD']);writeFileSync(join(repo,'file.txt'),'working draft\n');writeFileSync(join(repo,'new.txt'),'untracked draft\n');
  await connectRealCore(page,join(folder,'prepare-branch.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();
  await page.locator(`button#commit-${head}`).click({button:'right'});await page.getByRole('menuitem',{name:'Create branch here…',exact:true}).click();await page.getByLabel('New branch name',{exact:true}).fill('prepared/topic');await page.getByRole('button',{name:'Review branch',exact:true}).click();
  const prep=page.getByRole('region',{name:'Prepare working changes',exact:true});await expect(prep.getByRole('button',{name:'Stash on main',exact:true})).toBeEnabled({timeout:45000});await expect(page.getByRole('button',{name:'Create & open prepared/topic',exact:true})).toBeDisabled();expect(git(repo,['stash','list'])).toBe('');
  await prep.getByRole('button',{name:'Cancel',exact:true}).click();await expect(prep.getByRole('button',{name:'Review stash first…',exact:true})).toBeVisible();expect(git(repo,['branch','--show-current'])).toBe('main');expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('working draft\n');
  await prep.getByRole('button',{name:'Review stash first…',exact:true}).click();await prep.getByRole('button',{name:'Stash on main',exact:true}).click();await expect(page.getByRole('button',{name:'Create & open prepared/topic',exact:true})).toBeEnabled();expect(git(repo,['branch','--show-current'])).toBe('main');expect(git(repo,['status','--porcelain'])).toBe('');expect(git(repo,['stash','list'])).not.toBe('');
  await page.getByRole('button',{name:'Create & open prepared/topic',exact:true}).click();await expect(page.locator('.graph-actions')).toHaveCount(0);expect(git(repo,['branch','--show-current'])).toBe('prepared/topic');expect(git(repo,['stash','list'])).not.toBe('');expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('base\n');
  writeFileSync(join(repo,'file.txt'),'carry draft\n');await page.getByRole('button',{name:'Refresh',exact:true}).click();await page.locator(`button#commit-${head}`).click({button:'right'});await page.getByRole('menuitem',{name:'Create branch here…',exact:true}).click();await page.getByLabel('New branch name',{exact:true}).fill('carry/topic');await page.getByRole('button',{name:'Review branch',exact:true}).click();await prep.getByRole('button',{name:'Carry changes into the new branch',exact:true}).click();await page.getByRole('button',{name:'Create & open carry/topic',exact:true}).click();await expect(page.locator('.graph-actions')).toHaveCount(0);expect(git(repo,['branch','--show-current'])).toBe('carry/topic');expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('carry draft\n');expect(git(repo,['stash','list']).split('\n')).toHaveLength(1);
});

for(const operation of ['Merge into main…','Cherry-pick onto main…','Revert on main…','Rebase main onto this commit…'])test(`dirty ${operation} offers scoped stash then returns to review`,async({page})=>{
  test.setTimeout(120000);const slug=operation.split(' ')[0].toLowerCase(),repo=join(folder,`prepare-${slug}`);mkdirSync(repo);git(repo,['init','-b','main']);writeFileSync(join(repo,'file.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Base']);git(repo,['switch','-c','feature']);writeFileSync(join(repo,'incoming.txt'),'incoming\n');git(repo,['add','.']);git(repo,['commit','-m','Incoming']);const source=git(repo,['rev-parse','HEAD']);git(repo,['switch','main']);const head=git(repo,['rev-parse','HEAD']);writeFileSync(join(repo,'file.txt'),'draft\n');
  await connectRealCore(page,join(folder,`prepare-${slug}.json`));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.locator(`button#commit-${source}`).click({button:'right'});await page.getByRole('menuitem',{name:operation,exact:true}).click();const prep=page.getByRole('region',{name:'Prepare working changes',exact:true});await expect(prep.getByRole('button',{name:'Stash on main',exact:true})).toBeEnabled();expect(git(repo,['stash','list'])).toBe('');await prep.getByRole('button',{name:'Stash on main',exact:true}).click();await expect(prep).toHaveCount(0);await expect(page.locator('.merge-start-review')).toBeVisible();await expect(page.locator('.merge-start-review')).not.toContainText('Commit or preserve uncommitted work');expect(git(repo,['rev-parse','HEAD'])).toBe(head);expect(git(repo,['branch','--show-current'])).toBe('main');expect(git(repo,['status','--porcelain'])).toBe('');expect(git(repo,['stash','list'])).not.toBe('');expect(existsSync(join(repo,'.git/MERGE_HEAD'))).toBe(false);
});

test('Pop preparation retains the selected saved object after a new stash shifts its index',async({page})=>{
  test.setTimeout(120000);const repo=join(folder,'prepare-pop');mkdirSync(repo);git(repo,['init','-b','main']);writeFileSync(join(repo,'file.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Base']);writeFileSync(join(repo,'file.txt'),'original saved work\n');git(repo,['stash','push','-m','Original saved entry']);const saved=git(repo,['rev-parse','refs/stash']);writeFileSync(join(repo,'other.txt'),'current draft\n');
  await connectRealCore(page,join(folder,'prepare-pop.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.getByRole('button',{name:'Pop…',exact:true}).click();const prep=page.getByRole('region',{name:'Prepare working changes',exact:true});await expect(prep.getByRole('button',{name:'Stash on main',exact:true})).toBeEnabled({timeout:45000});await prep.getByRole('button',{name:'Stash on main',exact:true}).click();await expect(prep).toHaveCount(0);const outer=page.locator('.stash-controls').first();await expect(outer).toContainText('Original saved entry');await expect(outer.getByRole('button',{name:'Pop on main',exact:true})).toBeEnabled();expect(git(repo,['rev-parse','stash@{1}'])).toBe(saved);expect(git(repo,['status','--porcelain'])).toBe('');await outer.getByRole('button',{name:'Pop on main',exact:true}).click();await expect(page.locator('.stash-controls')).toHaveCount(0);expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('original saved work\n');expect(existsSync(join(repo,'other.txt'))).toBe(false);expect(git(repo,['stash','list']).split('\n')).toHaveLength(1);expect(git(repo,['show','stash@{0}^3:other.txt'])).toBe('current draft');
});

for(const mode of ['switch','pull'])test(`${mode} preparation saves overlapping work and rebuilds the original preview`,async({page})=>{
  test.setTimeout(120000);const repo=join(folder,`prepare-${mode}-checkout`);mkdirSync(repo);git(repo,['init','-b','main']);writeFileSync(join(repo,'file.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Base']);const base=git(repo,['rev-parse','HEAD']);let tip='';
  if(mode==='switch'){git(repo,['switch','-c','feature']);writeFileSync(join(repo,'file.txt'),'target\n');git(repo,['commit','-am','Target']);tip=git(repo,['rev-parse','HEAD']);git(repo,['switch','main']);}else{const bare=join(folder,'prepare-pull-checkout.git'),writer=join(folder,'prepare-pull-checkout-writer');git(folder,['init','--bare',bare]);git(repo,['remote','add','origin',bare]);git(repo,['push','-u','origin','main']);git(folder,['clone','--branch','main',bare,writer]);writeFileSync(join(writer,'file.txt'),'target\n');git(writer,['commit','-am','Target']);git(writer,['push','origin','main']);tip=git(writer,['rev-parse','HEAD']);git(repo,['fetch','origin']);}
  writeFileSync(join(repo,'file.txt'),'draft to keep\n');await connectRealCore(page,join(folder,`prepare-${mode}-checkout.json`));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();
  if(mode==='switch'){await page.getByRole('button',{name:'Switch branch',exact:true}).click();await page.getByRole('button',{name:'Select branch feature',exact:true}).click();}else await page.locator('.sync-pull').click();
  const prep=page.getByRole('region',{name:'Prepare working changes',exact:true});await expect(prep.getByRole('button',{name:'Stash on main',exact:true})).toBeEnabled();await prep.getByRole('button',{name:'Stash on main',exact:true}).click();await expect(prep).toHaveCount(0);const confirm=page.getByRole('button',{name:mode==='switch'?'Switch to feature':'Pull into main',exact:true});await expect(confirm).toBeEnabled();expect(git(repo,['rev-parse','HEAD'])).toBe(base);expect(git(repo,['stash','list'])).not.toBe('');await confirm.click();await expect(page.locator('.branch-current')).toContainText(mode==='switch'?'feature':'main');await expect.poll(()=>git(repo,['rev-parse','HEAD'])).toBe(tip);expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('target\n');expect(git(repo,['show','stash@{0}:file.txt'])).toBe('draft to keep');
});


test('header Fetch beside Refresh updates remote counts without changing local work',async({page})=>{
 const writer=join(folder,'header-writer'),repo=join(folder,'header-local');mkdirSync(writer);git(writer,['init','-b','main']);writeFileSync(join(writer,'file.txt'),'base\n');git(writer,['add','.']);git(writer,['commit','-m','Fetch base']);git(folder,['clone',writer,repo]);const head=git(repo,['rev-parse','HEAD']);git(repo,['tag','existing-version']);
 writeFileSync(join(repo,'file.txt'),'staged\n');git(repo,['add','file.txt']);writeFileSync(join(repo,'file.txt'),'draft\n');const index=readFileSync(join(repo,'.git/index'));
 let fetches=0;await connectRealCore(page,join(folder,'header-fetch.json'),command=>{if(command==='fetch_remote')fetches++;});await page.addInitScript(()=>{const transport=(window as unknown as {__TAURI_INTERNALS__:{invoke:(command:string,args:unknown)=>Promise<unknown>}}).__TAURI_INTERNALS__;const invoke=transport.invoke;transport.invoke=async(command,args)=>{if(command==='fetch_remote')await new Promise(resolve=>setTimeout(resolve,800));return invoke(command,args);};});await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.locator(`#commit-${head}`).click();
 writeFileSync(join(writer,'incoming.txt'),'incoming\n');git(writer,['add','.']);git(writer,['commit','-m','Incoming header fetch']);const tip=git(writer,['rev-parse','HEAD']);git(writer,['tag','existing-version']);git(writer,['tag','new-version']);
 const fetch=page.locator('.topbar .fetch-current');await expect(fetch).toBeEnabled();await expect(page.locator('.fetch-current + .refresh')).toHaveCount(1);await fetch.click();await expect(fetch).toBeDisabled();await expect(fetch).toHaveAttribute('aria-busy','true');await expect(fetch.locator('.loading-spin')).toHaveCount(1);await expect(page.locator('.refresh')).toBeDisabled();await expect.poll(()=>fetches).toBe(1);await expect(page.locator('.graph-actions')).toHaveCount(0,{timeout:45000});await expect(fetch).toBeEnabled();await expect(fetch).toHaveAttribute('aria-busy','false');await expect(page.locator('.sync-pull .sync-count')).toHaveText('1');await expect(page.locator(`#commit-${tip}`)).toBeVisible();await expect(page.locator(`#commit-${head}`)).toHaveAttribute('aria-pressed','true');expect(git(repo,['rev-parse','HEAD'])).toBe(head);expect(git(repo,['rev-parse','origin/main'])).toBe(tip);expect(readFileSync(join(repo,'.git/index'))).toEqual(index);expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('draft\n');expect(git(repo,['rev-parse','refs/tags/existing-version'])).toBe(head);expect(git(repo,['rev-parse','refs/tags/new-version'])).toBe(tip);expect(fetches).toBe(1);
});


test('header Fetch removes a merged source branch label after the server deletes it', async ({ page }) => {
  const writer = join(folder, 'merged-promotion-writer');
  const repo = join(folder, 'merged-promotion-local');
  const source = 'promote/release-to-main';
  mkdirSync(writer);
  git(writer, ['init', '-b', 'main']);
  writeFileSync(join(writer, 'file.txt'), 'base\n');
  git(writer, ['add', '.']);
  git(writer, ['commit', '-m', 'Base']);
  git(writer, ['switch', '-c', source]);
  writeFileSync(join(writer, 'file.txt'), 'promoted\n');
  git(writer, ['commit', '-am', 'Promote selected file']);
  const promoted = git(writer, ['rev-parse', 'HEAD']);
  git(writer, ['switch', 'main']);
  git(writer, ['merge', '--no-ff', source]);
  git(folder, ['clone', writer, repo]);

  await connectRealCore(page, join(folder, 'merged-promotion.json'));
  await page.goto('/');
  await page.getByLabel('Add an existing repository').fill(repo);
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  const row = page.locator(`#commit-${promoted}`);
  const label = row.locator(`[data-ref-name="refs/remotes/origin/${source}"]`);
  await expect(label).toBeVisible();
  git(writer, ['branch', '-d', source]);

  await page.locator('.topbar .fetch-current').click();
  await expect(label).toHaveCount(0);
  await expect(row).toBeVisible();
  await expect(row).toContainText('Promote selected file');
});


test('push without upstream compares the published branch instead of main and Pull uses that source',async({page},testInfo)=>{
 test.setTimeout(120000);
 const repo=join(folder,'published-sync'),bare=join(folder,'published-sync.git'),writer=join(folder,'published-writer');mkdirSync(repo);git(repo,['init','-b','main']);git(folder,['init','--bare',bare]);writeFileSync(join(repo,'file.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Base']);git(repo,['remote','add','origin',bare]);git(repo,['push','-u','origin','main']);git(repo,['switch','-c','feature/published']);for(const message of ['Feature one','Feature two'])git(repo,['commit','--allow-empty','-m',message]);const head=git(repo,['rev-parse','HEAD']);
 await connectRealCore(page,join(folder,'published-sync.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await expect(page.locator('.push-current .sync-count')).toHaveText('2');await page.locator('.push-current').click();await expect(page.getByRole('checkbox',{name:'Set this destination as upstream after push',exact:true})).not.toBeChecked();await page.getByRole('button',{name:'Check destination & review',exact:true}).click();await page.getByRole('button',{name:'Push reviewed branch',exact:true}).click();await expect(page.locator('.ref-manager')).toHaveCount(0,{timeout:45000});
 await expect(page.locator('.push-current .sync-count')).toHaveText('0');await expect(page.locator('.sync-pull .sync-count')).toHaveText('0');await expect(page.locator('.branch-current .branch-tracking')).toHaveText('=');await expect(page.locator('.push-current .sync-count')).toHaveAttribute('title',/refs\/remotes\/origin\/feature\/published/);expect(git(bare,['rev-parse','feature/published'])).toBe(head);expect(git(repo,['for-each-ref','--format=%(upstream)','refs/heads/feature/published'])).toBe('');
 git(folder,['clone','--branch','feature/published',bare,writer]);writeFileSync(join(writer,'incoming.txt'),'incoming\n');git(writer,['add','.']);git(writer,['commit','-m','Remote feature work']);git(writer,['push','origin','feature/published']);const incoming=git(writer,['rev-parse','HEAD']);await page.locator('.fetch-current').click();await expect(page.locator('.graph-actions')).toHaveCount(0,{timeout:45000});await expect(page.locator('.sync-pull .sync-count')).toHaveText('1');await expect(page.locator('.push-current .sync-count')).toHaveText('0');
 await page.locator('.sync-pull').click();const review=page.locator('.sync-review');await expect(review).toContainText('origin/feature/published → feature/published');await expect(review.getByRole('button',{name:'Fast-forward branch',exact:true})).toBeEnabled();await review.getByRole('button',{name:'Fast-forward branch',exact:true}).click();await expect(review).toHaveCount(0);await expect(page.locator('.sync-pull .sync-count')).toHaveText('0');await expect(page.locator('.push-current .sync-count')).toHaveText('0');expect(git(repo,['rev-parse','HEAD'])).toBe(incoming);expect(git(repo,['branch','--show-current'])).toBe('feature/published');expect(git(repo,['for-each-ref','--format=%(upstream)','refs/heads/feature/published'])).toBe('');await page.screenshot({path:testInfo.outputPath('published-branch-in-sync.png')});
});


test('standalone stash conflicts reopen as visual blocks and preserve staged unrelated files',async({page},testInfo)=>{
 test.setTimeout(150000);
 const repo=join(folder,'standalone-conflicts');mkdirSync(repo);git(repo,['init','-b','main']);
 for(const file of ['one.txt','two.txt'])writeFileSync(join(repo,file),'base\n');
 git(repo,['add','.']);git(repo,['commit','-m','Base']);
 for(const file of ['one.txt','two.txt'])writeFileSync(join(repo,file),'saved '+file+'\n');
 git(repo,['stash','push','-m','Saved']);const stash=git(repo,['rev-parse','refs/stash']);
 for(const file of ['one.txt','two.txt'])writeFileSync(join(repo,file),'current '+file+'\n');
 git(repo,['commit','-am','Current']);const head=git(repo,['rev-parse','HEAD']);
 const conflict=spawnSync('git',['-C',repo,'stash','apply'],{encoding:'utf8'});expect(conflict.status).toBe(1);
 writeFileSync(join(repo,'other.txt'),'staged work\n');git(repo,['add','other.txt']);writeFileSync(join(repo,'other.txt'),'unstaged work\n');
 await connectRealCore(page,join(folder,'standalone.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.locator('.working-row').click();
 const inspector=page.locator('.merge-detail');await expect(inspector).toContainText('2 unresolved conflicts');
 await expect(inspector.getByRole('button',{name:'Review merge commit',exact:true})).toHaveCount(0);
 const resolver=page.getByLabel('Conflict resolution editor',{exact:true});await expect(resolver).toBeVisible();
 await resolver.getByRole('checkbox',{name:'Include current block',exact:true}).check();await resolver.getByRole('checkbox',{name:'Include incoming block',exact:true}).check();
 await page.screenshot({path:testInfo.outputPath('stash-conflict-visual-resolution.png')});
 await resolver.getByRole('button',{name:'Review edited result',exact:true}).click();await inspector.getByRole('button',{name:'Apply resolution',exact:true}).click();await expect(inspector).toContainText('1 unresolved conflicts');
 await resolver.getByRole('checkbox',{name:'Include incoming block',exact:true}).check();await resolver.getByRole('button',{name:'Review edited result',exact:true}).click();await inspector.getByRole('button',{name:'Apply resolution',exact:true}).click();
 await expect(page.locator('.merge-detail')).toHaveCount(0);await expect(page.locator('.working-detail')).toBeVisible();
 expect(git(repo,['ls-files','--unmerged'])).toBe('');expect(git(repo,['show',':one.txt'])).toBe('current one.txt\nsaved one.txt');expect(git(repo,['show',':two.txt'])).toBe('saved two.txt');
 expect(git(repo,['show',':other.txt'])).toBe('staged work');expect(readFileSync(join(repo,'other.txt'),'utf8')).toBe('unstaged work\n');expect(git(repo,['rev-parse','HEAD'])).toBe(head);expect(git(repo,['rev-parse','refs/stash'])).toBe(stash);
});


test('tag form waits for inventory and recovers from a failed read without losing the tag name', async ({page}) => {
 const repo=join(folder,'tag-load-order');mkdirSync(repo);git(repo,['init','-b','main']);git(repo,['commit','--allow-empty','-m','Tag load order']);const oid=git(repo,['rev-parse','HEAD']);
 await connectRealCore(page,join(folder,'tag-load-order.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();
 await page.evaluate(()=>{
  const w=window as unknown as {__TAURI_INTERNALS__:{invoke:(command:string,args:unknown)=>Promise<unknown>};releaseTagRead?:()=>void};
  const invoke=w.__TAURI_INTERNALS__.invoke;let first=true;
  w.__TAURI_INTERNALS__.invoke=async(command,args)=>{
   if(command==='tag_refs'&&first){first=false;await new Promise<void>(resolve=>{w.releaseTagRead=resolve;});throw new Error('Disposable tag inventory read failure');}
   return invoke(command,args);
  };
 });
 await page.locator(`button#commit-${oid}`).click({button:'right'});await page.getByRole('menuitem',{name:'Create tag…',exact:true}).click();
 const panel=page.getByLabel('Version tag review',{exact:true}),name=panel.getByLabel('Tag name',{exact:true});
 await expect(name).toBeDisabled();await expect(panel.getByRole('button',{name:'Review tag',exact:true})).toBeDisabled();
 await expect.poll(()=>page.evaluate(()=>Boolean((window as unknown as {releaseTagRead?:()=>void}).releaseTagRead))).toBe(true);
 await page.evaluate(()=>(window as unknown as {releaseTagRead:()=>void}).releaseTagRead());
 await expect(panel.getByRole('alert')).toContainText('Tag list could not be verified');await expect(name).toBeDisabled();
 await panel.getByRole('button',{name:'Refresh tag list',exact:true}).click();await name.fill('v1.2.3');await panel.getByLabel('Tag type',{exact:true}).selectOption('lightweight');
 await panel.getByRole('button',{name:'Refresh tag list',exact:true}).click();await expect(name).toBeEnabled();await expect(name).toHaveValue('v1.2.3');
 await panel.getByRole('button',{name:'Review tag',exact:true}).click();expect(git(repo,['tag','--list','v1.2.3'])).toBe('');
 await panel.getByRole('button',{name:'Create reviewed tag',exact:true}).click();await expect(panel).toContainText('Tag created: v1.2.3');expect(git(repo,['rev-parse','v1.2.3'])).toBe(oid);
});

test('tag inventory discovers remote-only names, searches all pages and rejects new duplicates',async({page})=>{
 test.setTimeout(120000);
 const repo=join(folder,'tag-inventory'),bare=join(folder,'tag-inventory.git');mkdirSync(repo);
 git(repo,['init','-b','main']);git(repo,['commit','--allow-empty','-m','Tag inventory base']);const oid=git(repo,['rev-parse','HEAD']);
 git(folder,['init','--bare',bare]);git(repo,['remote','add','origin',bare]);
 for(let i=0;i<12;i++)git(repo,['tag',`v1.0.${i}`]);
 git(repo,['tag','-a','v9.0.0','-m','Remote version']);git(repo,['push','origin','refs/tags/v9.0.0']);git(repo,['tag','-d','v9.0.0']);git(repo,['pack-refs','--all']);
 await connectRealCore(page,join(folder,'tag-inventory.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();
 await page.locator(`button#commit-${oid}`).click({button:'right'});await page.getByRole('menuitem',{name:'Create tag…',exact:true}).click();
 const panel=page.getByLabel('Version tag review',{exact:true}),list=panel.getByRole('region',{name:'Existing tags',exact:true});
 await expect(list.locator('li')).toHaveCount(5);await expect(list.locator('li').first()).toContainText('v9.0.0');await expect(list.locator('li').first()).toContainText('origin');await expect(list).toContainText('Page 1 of 3');
 await list.getByLabel('Search existing tags',{exact:true}).fill('v1.0.0');await expect(list.locator('li')).toHaveCount(1);
 await panel.getByLabel('Tag name',{exact:true}).fill('v9.0.0');await expect(panel.getByRole('button',{name:'Review tag',exact:true})).toBeDisabled();
 // The destination gains a new name after the list was opened: review must recheck it.
 git(repo,['tag','v10.0.0']);git(repo,['push','origin','refs/tags/v10.0.0']);git(repo,['tag','-d','v10.0.0']);
 await panel.getByLabel('Tag name',{exact:true}).fill('v10.0.0');await panel.getByRole('button',{name:'Review tag',exact:true}).click();await expect(panel).toContainText('This tag name already exists.');await expect(panel.getByRole('button',{name:'Review tag',exact:true})).toBeDisabled();
 expect(git(repo,['tag','--list','v9.0.0'])).toBe('');expect(git(repo,['tag','--list','v10.0.0'])).toBe('');
 await list.getByLabel('Check tags on remote',{exact:true}).selectOption('');await list.getByLabel('Search existing tags',{exact:true}).fill('v9.0.0');await expect(list).toContainText('No matching tags.');await expect(panel.getByRole('button',{name:'Review tag',exact:true})).toBeEnabled();
});

test('remote-only annotated tags decorate the graph before Fetch and deduplicate after import',async({page},testInfo)=>{
 const repo=join(folder,'tag-graph'),bare=join(folder,'tag-graph.git');mkdirSync(repo);
 git(repo,['init','-b','main']);git(repo,['commit','--allow-empty','-m','Version base']);const oid=git(repo,['rev-parse','HEAD']);
 git(repo,['branch','release']);git(folder,['init','--bare',bare]);git(repo,['remote','add','origin',bare]);git(repo,['push','origin','main']);
 git(repo,['tag','-a','0.0.35','-m','Release version']);git(repo,['push','origin','refs/tags/0.0.35']);git(repo,['tag','-d','0.0.35']);
 await connectRealCore(page,join(folder,'tag-graph.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();
 const badge=page.locator(`[data-ref-name="refs/tags/0.0.35"]`);await expect(badge).toHaveCount(0);
 const remoteBadge=page.locator('[data-remote-tag="true"]').filter({hasText:'0.0.35'});
 await expect(remoteBadge).toBeVisible();await expect(remoteBadge).toContainText('origin');
 await expect(remoteBadge.locator('[data-tag-publication="published"]')).toHaveAttribute('title', 'Published on origin');
 await remoteBadge.dblclick();await expect(page.locator('.graph-actions')).toHaveCount(0);expect(git(repo,['symbolic-ref','--short','HEAD'])).toBe('main');
 expect(git(repo,['tag','--list','0.0.35'])).toBe('');
 await page.screenshot({path:testInfo.outputPath('remote-tag-before-fetch.png')});
 await page.locator(`button#commit-${oid}`).click({button:'right'});await page.getByRole('menuitem',{name:'Create tag…',exact:true}).click();
 const panel=page.getByLabel('Version tag review',{exact:true});await expect(panel.locator('.existing-tags')).toContainText('0.0.35');expect(git(repo,['tag','--list','0.0.35'])).toBe('');
 await panel.getByRole('button',{name:'Back',exact:true}).click();await page.keyboard.press('Escape');
 await page.locator('.topbar .fetch-current').click();await expect(page.locator('.topbar .fetch-current')).toBeEnabled({timeout:45000});
 await expect(badge).toBeVisible();await expect(badge).toContainText('0.0.35');await expect(remoteBadge).toHaveCount(0);await expect(page.locator('.graph-ref.current')).toContainText('main');
 expect(git(repo,['rev-parse','HEAD'])).toBe(oid);expect(git(repo,['status','--porcelain'])).toBe('');expect(git(repo,['cat-file','-t','0.0.35'])).toBe('tag');
});


test('late remote tag evidence cannot leak into another repository',async({page})=>{
 const first=join(folder,'tag-scope-first'),second=join(folder,'tag-scope-second'),bare=join(folder,'tag-scope.git');
 for(const repo of [first,second]){mkdirSync(repo);git(repo,['init','-b','main']);git(repo,['commit','--allow-empty','-m','Scoped history']);}
 git(folder,['init','--bare',bare]);git(first,['remote','add','origin',bare]);git(first,['tag','remote-version']);git(first,['push','origin','refs/tags/remote-version']);git(first,['tag','-d','remote-version']);
 await connectRealCore(page,join(folder,'tag-scope.json'));
 await page.addInitScript(()=>{
   const w=window as unknown as {__TAURI_INTERNALS__:{invoke:(command:string,args?:unknown)=>Promise<unknown>};releaseTags?:()=>void;releasedTags?:boolean};
   const invoke=w.__TAURI_INTERNALS__.invoke;
   w.__TAURI_INTERNALS__.invoke=async(command,args)=>{const result=await invoke(command,args);if(command==='remote_graph_tags'&&(result as {tags?:unknown[]}).tags?.length){await new Promise<void>(resolve=>{w.releaseTags=resolve;});w.releasedTags=true;}return result;};
 });
 await page.goto('/');await page.getByLabel('Add an existing repository').fill(first);await page.getByRole('button',{name:'Open',exact:true}).click();
 await expect.poll(()=>page.evaluate(()=>Boolean((window as unknown as {releaseTags?:()=>void}).releaseTags))).toBe(true);
 await page.keyboard.press('Control+o');await page.getByLabel('Add an existing repository').fill(second);await page.getByRole('button',{name:'Open',exact:true}).click();
 await expect(page.locator('.repo-picker')).toContainText('tag-scope-second');
 await page.evaluate(()=>(window as unknown as {releaseTags:()=>void}).releaseTags());
 await expect.poll(()=>page.evaluate(()=>(window as unknown as {releasedTags?:boolean}).releasedTags)).toBe(true);
 await expect(page.locator('[data-remote-tag]')).toHaveCount(0);await expect(page.locator('.commit-row')).toContainText('Scoped history');
});

test('edit file opens and saves UTF-8 working text larger than 512 KiB', async ({page})=>{
  const repo=join(folder,'large-file-editor');mkdirSync(repo);git(repo,['init','-b','main']);
  writeFileSync(join(repo,'settings.yaml'),'setting: original\n');git(repo,['add','.']);git(repo,['commit','-m','Initial configuration']);
  const original='setting: ภาษาไทย 😀\n'.repeat(20000);expect(Buffer.byteLength(original)).toBeGreaterThan(512*1024);
  writeFileSync(join(repo,'settings.yaml'),original);const head=git(repo,['rev-parse','HEAD']);const index=git(repo,['write-tree']);
  await connectRealCore(page,join(folder,'large-file-editor.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();
  await page.locator('.commit-row').filter({hasText:'Initial configuration'}).click();await page.getByRole('button',{name:'Edit file',exact:true}).click();
  const editor=page.getByRole('region',{name:'Edit current working file',exact:true});const text=editor.getByRole('textbox',{name:'Edit current file content',exact:true});
  const first=await text.inputValue();expect(original.startsWith(first)).toBe(true);expect(first.length).toBeLessThanOrEqual(32768);await text.fill('# edited\n'+first);
  await editor.getByRole('button',{name:'Next section',exact:true}).click();const second=await text.inputValue();await text.fill('# second edit\n'+second);await editor.getByRole('button',{name:'Previous section',exact:true}).click();await expect(text).toHaveValue('# edited\n'+first);const changed='# edited\n'+first+'# second edit\n'+original.slice(first.length);
  await text.focus();await text.press('Control+f');
  const find=editor.getByRole('searchbox',{name:'Find in file'});
  await find.fill('# second edit');
  await expect(editor.locator('.syntax-mirror mark').first()).toBeInViewport();
  await expect(text).toHaveValue('# second edit\n'+second);
  await find.press('Escape');await expect(text).toBeFocused();
  await editor.getByRole('button',{name:'Find in file'}).click();
  await find.fill('no such setting');await expect(editor.getByText('No matches',{exact:true})).toBeVisible();
  await find.fill('ภาษาไทย');await find.press('Shift+Enter');
  await expect(text).not.toHaveValue('# edited\n'+first);
  await find.press('Enter');await expect(text).toHaveValue('# edited\n'+first);
  await editor.getByRole('button',{name:'Close search'}).click();
  await editor.getByRole('button',{name:'Save working file',exact:true}).click();await expect(editor).toHaveCount(0);
  expect(readFileSync(join(repo,'settings.yaml'),'utf8')).toBe(changed);expect(git(repo,['rev-parse','HEAD'])).toBe(head);expect(git(repo,['write-tree'])).toBe(index);
});


test('working editor colors YAML safely and keeps the mirror aligned while editing',async({page},testInfo)=>{
 const repo=join(folder,'syntax-editor');mkdirSync(repo);git(repo,['init','-b','main']);
 const content='# configuration\nname: "ภาษาไทย 😀 <script>window.injected=true</script>"\nenabled: true\n'+Array.from({length:80},(_,i)=>`entry_${i}: "${'wide text '.repeat(30)}"`).join('\n')+'\n';
 writeFileSync(join(repo,'settings.yaml'),content);git(repo,['add','.']);git(repo,['commit','-m','Syntax fixture']);const head=git(repo,['rev-parse','HEAD']);const index=git(repo,['write-tree']);
 await connectRealCore(page,join(folder,'syntax-editor.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.getByRole('button',{name:'Edit file',exact:true}).click();
 const editor=page.getByRole('region',{name:'Edit current working file',exact:true});const text=editor.getByRole('textbox',{name:'Edit current file content',exact:true});const mirror=editor.locator('.syntax-mirror');
 await expect(text).toHaveValue(content);await expect(mirror.locator('.syntax-string').first()).toBeVisible();await expect(mirror.locator('.syntax-comment').first()).toHaveText('# configuration');expect(await page.evaluate(()=>(window as any).injected)).toBeUndefined();
 const changed=content+'tail: "edited ไทย"\n';await text.fill(changed);await expect(mirror).toHaveText(changed+'\n');
 await text.evaluate(area=>{area.scrollTop=300;area.scrollLeft=80;area.dispatchEvent(new Event('scroll'));});
 await expect.poll(()=>editor.locator('.syntax-editor').evaluate(root=>{const a=root.querySelector('textarea')!,b=root.querySelector('pre')!;return Math.abs(a.scrollTop-b.scrollTop)+Math.abs(a.scrollLeft-b.scrollLeft);})).toBeLessThan(2);
 await page.locator('.commit-diff-dock').screenshot({path:testInfo.outputPath('syntax-editor-dark.png')});
 await page.evaluate(async()=>{const {setTheme}=await import('/src/theme.ts');setTheme('light');});await page.locator('.commit-diff-dock').screenshot({path:testInfo.outputPath('syntax-editor-light.png')});await expect(text).toHaveValue(changed);
 await editor.getByRole('button',{name:'Save working file',exact:true}).click();await expect(editor).toHaveCount(0);expect(readFileSync(join(repo,'settings.yaml'),'utf8')).toBe(changed);expect(git(repo,['rev-parse','HEAD'])).toBe(head);expect(git(repo,['write-tree'])).toBe(index);
});

test('repository management renames missing entries, reconnects moved folders and removes only workspace membership',async({page},testInfo)=>{
  test.setTimeout(120000);
  const repo=join(folder,'manage-original'),moved=join(folder,'manage-moved'),state=join(folder,'manage.json');
  mkdirSync(repo);git(repo,['init','-b','main']);writeFileSync(join(repo,'file.txt'),'original\n');git(repo,['add','.']);git(repo,['commit','-m','Management fixture']);
  const head=git(repo,['rev-parse','HEAD']);writeFileSync(join(repo,'file.txt'),'keep dirty work\n');
  await connectRealCore(page,state);await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();
  await expect(page.locator('.repo-picker')).toContainText('manage-original');
  renameSync(repo,moved);
  await page.locator('.repo-picker').click();await page.getByRole('button',{name:'Manage repository manage-original',exact:true}).click();
  const editor=page.getByRole('form',{name:'Manage repository',exact:true});
  await expect(page.getByRole('dialog',{name:'Manage repository',exact:true})).toBeVisible();await expect(editor.getByLabel('Display name',{exact:true})).toHaveValue('manage-original');await expect(editor.getByLabel('Repository folder',{exact:true})).toHaveValue(/manage-original$/);
  await editor.getByLabel('Display name',{exact:true}).fill('Friendly project');await editor.getByRole('button',{name:'Save changes',exact:true}).click();
  await expect(editor).toHaveCount(0);await expect(page.locator('.repo-picker')).toContainText('Friendly project');
  await page.locator('.repo-option-main').click({button:'right'});await expect(editor).toBeVisible();
  await editor.getByLabel('Repository folder',{exact:true}).fill(join(folder,'missing-folder'));await editor.getByRole('button',{name:'Save changes',exact:true}).click();await expect(editor.getByRole('alert')).toContainText('Choose an existing repository root');
  await editor.getByLabel('Repository folder',{exact:true}).fill(moved);await editor.getByRole('button',{name:'Save changes',exact:true}).click();await expect(editor).toHaveCount(0);
  await page.keyboard.press('Escape');await expect(page.locator(`button#commit-${head}`)).toBeVisible();await page.reload();await expect(page.locator('.repo-picker')).toContainText('Friendly project');
  await page.locator('.repo-picker').click();await page.getByRole('button',{name:'Manage repository Friendly project',exact:true}).click();await editor.getByRole('button',{name:'Remove from workspace…',exact:true}).click();await expect(editor).toContainText('Files, Git history and other workspaces stay unchanged.');
  await page.screenshot({path:testInfo.outputPath('repository-membership-remove.png')});await editor.getByRole('button',{name:'Remove from workspace',exact:true}).click();await expect(editor).toHaveCount(0);await expect(page.locator('.repo-list')).toContainText('No repositories yet.');
  expect(git(moved,['rev-parse','HEAD'])).toBe(head);expect(readFileSync(join(moved,'file.txt'),'utf8')).toBe('keep dirty work\n');await page.reload();await page.locator('.repo-picker').click();await expect(page.locator('.repo-list')).toContainText('No repositories yet.');
});

test('repository management protects commit drafts before path changes or removal',async({page})=>{
  const repo=join(folder,'manage-draft');mkdirSync(repo);git(repo,['init','-b','main']);writeFileSync(join(repo,'file.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Draft fixture']);writeFileSync(join(repo,'file.txt'),'changed\n');
  await connectRealCore(page,join(folder,'manage-draft.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();
  await page.locator('.working-row').click();await page.getByLabel('Summary',{exact:true}).fill('Keep my draft');await page.locator('.repo-picker').click();await page.getByRole('button',{name:'Manage repository manage-draft',exact:true}).click();
  const editor=page.getByRole('form',{name:'Manage repository',exact:true});await expect(editor).toContainText('Save or clear this repository’s drafts');await expect(editor.getByRole('button',{name:'Remove from workspace…',exact:true})).toBeEnabled();
  await editor.getByLabel('Repository folder',{exact:true}).fill(join(folder,'another-location'));await expect(editor.getByRole('button',{name:'Save changes',exact:true})).toBeDisabled();await editor.getByRole('button',{name:'Cancel',exact:true}).click();await page.keyboard.press('Escape');await expect(page.getByLabel('Summary',{exact:true})).toHaveValue('Keep my draft');
});

test('repository management dialog ends a hidden terminal by confirmation and removes an entry with empty edit fields',async({page},testInfo)=>{
  const repo=join(folder,'manage-terminal');mkdirSync(repo);git(repo,['init','-b','main']);writeFileSync(join(repo,'file.txt'),'preserve files\n');git(repo,['add','.']);git(repo,['commit','-m','Terminal fixture']);const head=git(repo,['rev-parse','HEAD']);
  await connectRealCore(page,join(folder,'manage-terminal.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await expect(page.locator('.terminal-toggle')).toBeEnabled();
  await page.evaluate(async path=>{const {api}=await import('/src/api.ts');(window as any).closedSessions=0;api.terminalOpen=async()=>({id:'manage-shell',path,shell:'/bin/sh'});api.terminalRead=async()=>({data:[],dropped:false,exited:false});api.terminalWrite=async()=>{};api.terminalResize=async()=>{};api.terminalClose=async()=>{(window as any).closedSessions++;};},repo);
  await page.locator('.terminal-toggle').click();await expect(page.locator('.terminal-context')).toContainText(repo);await page.getByRole('button',{name:'Hide terminal',exact:true}).click();
  await page.locator('.repo-picker').click();const manage=page.getByRole('button',{name:'Manage repository manage-terminal',exact:true});await manage.click();const dialog=page.getByRole('dialog',{name:'Manage repository',exact:true});
  await expect(dialog.getByLabel('Display name',{exact:true})).toHaveValue('manage-terminal');await expect(dialog.getByLabel('Repository folder',{exact:true})).toHaveValue(/manage-terminal$/);
  await page.keyboard.press('Escape');await expect(dialog).toHaveCount(0);await expect(page.locator('#workspace-picker')).toBeVisible();await expect(manage).toBeFocused();await manage.click();
  await dialog.getByLabel('Display name',{exact:true}).fill('');await dialog.getByLabel('Repository folder',{exact:true}).fill('');await dialog.getByRole('button',{name:'Remove from workspace…',exact:true}).click();await expect(dialog).toContainText('Remove manage-terminal from this workspace?');await expect(dialog.getByRole('button',{name:'Remove from workspace',exact:true})).toBeDisabled();
  await dialog.getByRole('button',{name:'End Terminal session…',exact:true}).click();await expect(dialog).toContainText('End this shell and its running commands?');expect(await page.evaluate(()=>(window as any).closedSessions)).toBe(0);
  await dialog.locator('.repo-terminal-review').getByRole('button',{name:'Cancel',exact:true}).click();expect(await page.evaluate(()=>(window as any).closedSessions)).toBe(0);await dialog.getByRole('button',{name:'End Terminal session…',exact:true}).click();await dialog.getByRole('button',{name:'End session',exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>(window as any).closedSessions)).toBe(1);await expect(dialog.getByRole('button',{name:'Remove from workspace',exact:true})).toBeEnabled();await page.screenshot({path:testInfo.outputPath('repository-management-dialog.png')});await dialog.getByRole('button',{name:'Remove from workspace',exact:true}).click();await expect(dialog).toHaveCount(0);await expect(page.locator('.repo-picker')).toBeFocused();await expect(page.locator('.repo-list')).toContainText('No repositories yet.');expect(git(repo,['rev-parse','HEAD'])).toBe(head);expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('preserve files\n');
});

test('Undo and Redo local commit preserve files, restore history and block edited results',async({page})=>{
 const repo=join(folder,'undo-redo-local');mkdirSync(repo);git(repo,['init','-b','main']);writeFileSync(join(repo,'file.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Undo base']);const base=git(repo,['rev-parse','HEAD']);writeFileSync(join(repo,'file.txt'),'edited\n');git(repo,['commit','-am','Undo tip']);const tip=git(repo,['rev-parse','HEAD']);
 await connectRealCore(page,join(folder,'undo-redo.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();
 await expect(page.locator('.undo-current')).toBeEnabled();await expect(page.locator('.redo-current')).toBeDisabled();await page.locator('.undo-current').click();
 const review=page.locator('.commit-history-review');await expect(review).toContainText('Undo tip');await expect(review.getByRole('button',{name:'Undo and keep changes',exact:true})).toBeDisabled();await review.getByRole('checkbox').check();await review.getByRole('button',{name:'Undo and keep changes',exact:true}).click();await expect(review).toHaveCount(0);
 expect(git(repo,['rev-parse','HEAD'])).toBe(base);expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('edited\n');expect(git(repo,['status','--porcelain'])).toBe('M  file.txt');await expect(page.locator('.redo-current')).toBeEnabled();
 await page.locator('.redo-current').click();await expect(review).toContainText('Restore the original commit.');await review.getByRole('button',{name:'Restore commit',exact:true}).click();await expect(review).toHaveCount(0);expect(git(repo,['rev-parse','HEAD'])).toBe(tip);expect(git(repo,['status','--porcelain'])).toBe('');await expect(page.locator('.redo-current')).toBeDisabled();
 await page.locator('.undo-current').click();await review.getByRole('checkbox').check();await review.getByRole('button',{name:'Undo and keep changes',exact:true}).click();await expect(review).toHaveCount(0);await expect(page.locator('.redo-current')).toBeEnabled();writeFileSync(join(repo,'file.txt'),'new edits\n');await page.locator('.redo-current').click();await expect(review).toContainText('Files or staging have changed.');await expect(review.getByRole('button',{name:'Restore commit',exact:true})).toBeDisabled();expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('new edits\n');
});


test('selection performance coalesces superseded real reads and preserves the final selection',async({page},testInfo)=>{
  test.setTimeout(120000);
  let held=false,started=0;let release=()=>{};let gate=Promise.resolve();
  await connectRealCore(page,join(folder,'selection-perf.json'),async command=>{if(command==='commit_detail'&&held){started++;if(started===1)await gate;}});
  await page.goto('/');await page.getByLabel('Add an existing repository').fill(repository);await page.getByRole('button',{name:'Open',exact:true}).click();
  await expect(page.locator('.commit-inspector .commit-identity code')).not.toBeEmpty();
  const samples=[];const rounds=Number(process.env.GITNOVA_PERF_SAMPLES??'1');
  try{for(let round=0;round<rounds;round++){
    await expect(page.locator('.sync-state')).toHaveCount(0);
    gate=new Promise<void>(resolve=>{release=resolve;});started=0;held=true;
    const begin=Date.now();let oid='';
    for(let n=0;n<12;n++){
      oid=await page.evaluate(n=>{const rows=document.querySelectorAll<HTMLButtonElement>('.commit-row:not(.stash-graph-row)');const row=rows[(n+1)%rows.length];row.click();return row.id.slice(7);},n);
      if(n===0)await expect.poll(()=>started).toBe(1);
    }
    release();await expect(page.locator('.commit-inspector .commit-identity code')).toHaveText(oid.slice(0,8));
    // Drain all started reads so the next round never overlaps this sample.
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    samples.push({milliseconds:Date.now()-begin,startedReads:started,selections:12});held=false;
    if(process.env.GITNOVA_PERF_BASELINE!=='1')expect(started).toBeLessThanOrEqual(3);
  }}finally{release();held=false;}
  await testInfo.attach('selection-performance.json',{body:JSON.stringify({samples,scope:'Chromium real Rust core transport; first read held until burst submitted, then released. Not native IPC.'}),contentType:'application/json'});
  if(process.env.GITNOVA_PERF_OUTPUT)writeFileSync(process.env.GITNOVA_PERF_OUTPUT,JSON.stringify({samples},null,2));
});

test('deep graph refresh publishes its validated first page and yields restoration to user selection',async({page})=>{
  const repo=join(folder,'progressive-refresh');mkdirSync(repo);git(repo,['init','-b','main']);
  let stream='';for(let i=0;i<350;i++)stream+=`commit refs/heads/main\ncommitter Test <test@example.invalid> ${1700000000+i} +0000\ndata ${`Commit ${i}\n`.length}\nCommit ${i}\n\n`;
  execFileSync('git',['-C',repo,'fast-import','--quiet'],{input:stream+'done\n',stdio:['pipe','pipe','pipe']});git(repo,['reset','--hard','HEAD']);
  let hold=false,entered=false;let release=()=>{};const gate=new Promise<void>(resolve=>{release=resolve;});
  await connectRealCore(page,join(folder,'progressive-refresh.json'),async(command,args)=>{if(hold&&command==='graph_page'&&(args as {cursor?:unknown}).cursor){entered=true;await gate;}});
  await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();
  await page.getByRole('button',{name:'Load older commits',exact:true}).click();await expect(page.locator('.app-footer')).toContainText('1–200 commits');
  await page.locator('.history-scroll').evaluate(node=>{node.scrollTop=2500;});
  git(repo,['commit','--allow-empty','-m','External refresh ready']);hold=true;
  try{
    await page.locator('.topbar .refresh').click();await expect.poll(()=>entered).toBe(true);
    // The second real Git page is still held; first page is already usable.
    await expect(page.locator('.commit-row').first()).toContainText('External refresh ready');
    await page.locator('.commit-row').nth(2).click();const selected=await page.locator('.commit-row.selected').getAttribute('id');
    hold=false;release();await expect(page.locator('.sync-state')).toHaveCount(0);
    await expect(page.locator('.commit-row.selected')).toHaveAttribute('id',selected!);
    await expect(page.locator('.app-footer')).toContainText('1–100 commits');
    expect(git(repo,['status','--porcelain'])).toBe('');
  }finally{hold=false;release();}
});

test('rapid working-file selections keep the final diff and coalesce replaced native reads',async({page},testInfo)=>{
 test.setTimeout(120000);
 const repo=join(folder,'working-selection-perf');mkdirSync(repo);git(repo,['init','-b','main']);
 for(let i=0;i<4;i++)writeFileSync(join(repo,`file-${i}.txt`),`base ${i}\n`);
 git(repo,['add','.']);git(repo,['commit','-m','Fixture base']);
 for(let i=0;i<4;i++)writeFileSync(join(repo,`file-${i}.txt`),`changed ${i}\n`);
 let held=false,started=0;let release=()=>{};let gate=Promise.resolve();
 await connectRealCore(page,join(folder,'working-selection-perf.json'),async command=>{if(command==='preview_hunks'&&held){started++;if(started===1)await gate;}});
 await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();
 await page.locator('.working-row').click();await expect(page.locator('.dock-file-heading')).toBeVisible();
 const samples=[];const rounds=Number(process.env.GITNOVA_PERF_SAMPLES??'1');
 try{for(let round=0;round<rounds;round++){
  gate=new Promise<void>(resolve=>{release=resolve;});started=0;held=true;const begin=Date.now();
  let path='';
  for(let i=0;i<12;i++){
   path=await page.evaluate(i=>{const files=document.querySelectorAll<HTMLButtonElement>('.working-detail .changed-file');const active=[...files].findIndex(file=>file.classList.contains('active'));const file=files[(active+1)%files.length];file.click();return file.title;},i);
   if(i===0)await expect.poll(()=>started).toBe(1);
  }
  release();await expect(page.locator('.dock-file-heading code')).toHaveText(path);await expect(page.locator('.patch-viewport')).toContainText(`changed ${path.match(/\d+/)![0]}`);
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  samples.push({milliseconds:Date.now()-begin,selections:12,startedReads:started});expect(started).toBeLessThanOrEqual(3);held=false;
 }}finally{release();held=false;}
 expect(git(repo,['diff','--cached','--name-only'])).toBe('');expect(git(repo,['status','--porcelain']).split('\n')).toHaveLength(4);
 await testInfo.attach('working-selection-performance.json',{body:JSON.stringify({samples,scope:'Chromium real Rust core; gated first read, not native WebView or uncontrolled input'}),contentType:'application/json'});
 if(process.env.GITNOVA_WORKING_PERF_OUTPUT)writeFileSync(process.env.GITNOVA_WORKING_PERF_OUTPUT,JSON.stringify({samples},null,2));
});


test('parent push guides publication of a detached submodule without recursive writes', async ({ page },testInfo) => {
  test.setTimeout(240000);
  const parent=join(folder,'publish-parent'), source=join(folder,'publish-source'), childRemote=join(folder,'publish-child.git'), parentRemote=join(folder,'publish-parent.git');
  mkdirSync(source); git(source,['init','-b','main']); writeFileSync(join(source,'child.txt'),'first\n'); git(source,['add','.']); git(source,['commit','-m','First child']);
  const first=git(source,['rev-parse','HEAD']); git(folder,['init','--bare',childRemote]); git(source,['remote','add','origin',childRemote]); git(source,['push','origin','main']); git(childRemote,['symbolic-ref','HEAD','refs/heads/main']);
  mkdirSync(parent); git(parent,['init','-b','main']); git(parent,['-c','protocol.file.allow=always','submodule','add',childRemote,'child']); git(parent,['commit','-am','Track child']);
  git(folder,['init','--bare',parentRemote]); git(parent,['remote','add','origin',parentRemote]); git(parent,['push','-u','origin','main']); const before=git(parent,['rev-parse','HEAD']);
  const child=join(parent,'child'); git(child,['switch','--detach']); writeFileSync(join(child,'child.txt'),'unpublished\n'); git(child,['commit','-am','Saved child work']); const tip=git(child,['rev-parse','HEAD']);
  git(parent,['add','child']); git(parent,['commit','-m','Record saved child']); const parentTip=git(parent,['rev-parse','HEAD']);
  await connectRealCore(page,join(folder,'publish-child-state.json')); await page.goto('/');
  await page.getByLabel('Add an existing repository').fill(parent); await page.getByRole('button',{name:'Open',exact:true}).click();
  await expect(page.locator('.push-current')).toBeEnabled(); await page.locator('.push-current').click();
  await page.getByLabel('Destination branch',{exact:true}).selectOption({label:'Enter branch name…'});await page.getByLabel('Destination branch · Branch name',{exact:true}).fill('review/custom');await page.getByLabel('Set this destination as upstream after push',{exact:true}).check();
  await page.getByRole('button',{name:'Check destination & review',exact:true}).click(); await expect(page.getByRole('button',{name:'Push reviewed branch',exact:true})).toBeDisabled();
  const openChild=page.getByRole('button',{name:`Review branch at required commit ${tip.slice(0,8)}`,exact:true}); await expect(openChild).toBeEnabled({timeout:45000});
  expect(git(parentRemote,['rev-parse','main'])).toBe(before); expect(git(childRemote,['rev-parse','main'])).toBe(first);
  await openChild.click(); await expect(page.locator('.branch-current')).toContainText('Detached');
  await page.screenshot({path:testInfo.outputPath('child-return-push.png')});
  await page.setViewportSize({width:1024,height:768});expect(await page.locator('.topbar').evaluate(node=>node.scrollWidth<=node.clientWidth)).toBe(true);await expect(page.getByRole('button',{name:'Return to publish-parent Push',exact:true})).toBeVisible();await page.setViewportSize({width:1360,height:900});
  await expect(page.locator('.graph-actions')).toContainText('Review a branch at the required historical submodule commit.');
  await page.getByLabel('New branch name',{exact:true}).fill('saved/child'); await page.getByRole('button',{name:'Review branch',exact:true}).click();
  await page.getByRole('button',{name:'Create & open saved/child',exact:true}).click(); await expect(page.locator('.graph-actions')).toHaveCount(0,{timeout:45000});
  expect(git(child,['branch','--show-current'])).toBe('saved/child'); expect(git(child,['rev-parse','HEAD'])).toBe(tip);
  await expect(page.locator('.push-current')).toBeEnabled(); await page.locator('.push-current').click(); await page.getByRole('button',{name:'Check destination & review',exact:true}).click(); await page.getByRole('button',{name:'Push reviewed branch',exact:true}).click(); await expect(page.locator('.ref-manager')).toHaveCount(0,{timeout:45000});
  expect(git(childRemote,['rev-parse','saved/child'])).toBe(tip); expect(git(childRemote,['rev-parse','main'])).toBe(first); expect(git(parentRemote,['rev-parse','main'])).toBe(before);
  await page.getByRole('button',{name:'Return to publish-parent Push',exact:true}).click();await expect(page.locator('.branch-current')).toContainText('main');
  await expect(page.getByLabel('Destination branch',{exact:true})).toHaveValue('review/custom');await expect(page.getByLabel('Set this destination as upstream after push',{exact:true})).toBeChecked();await expect(page.getByLabel('Use buffered HTTPS upload (16 MiB)',{exact:true})).not.toBeChecked();expect(git(parentRemote,['rev-parse','main'])).toBe(before); await page.getByRole('button',{name:'Check destination & review',exact:true}).click(); await page.getByRole('button',{name:'Push reviewed branch',exact:true}).click(); await expect(page.locator('.ref-manager')).toHaveCount(0,{timeout:45000});
  expect(git(parentRemote,['rev-parse','review/custom'])).toBe(parentTip);expect(git(parentRemote,['rev-parse','main'])).toBe(before);expect(git(parent,['rev-parse','--abbrev-ref','@{upstream}'])).toBe('origin/review/custom'); expect(git(parent,['status','--porcelain'])).toBe('');
});


for(const ending of ['LF','CRLF'])for(const layout of ['Unified','Side by side'])test(`edit file reveals the visible diff in a shifted multi-section working file (${layout}, ${ending})`,async({page},testInfo)=>{
  const newline=ending==='CRLF'?'\r\n':'\n';
  const repo=join(folder,`edit-location-${layout.replaceAll(' ','-')}-${ending}`);mkdirSync(repo);git(repo,['init','-b','main']);
  const lines=Array.from({length:6000},(_,i)=>`setting_${i+1}: "configuration value ${i+1}"`);
  writeFileSync(join(repo,'settings.yaml'),lines.join(newline)+newline);git(repo,['add','.']);git(repo,['commit','-m','Original long configuration']);
  lines[10]='setting_11: "first change"';lines[5101]='setting_5102: "fix this value"';
  writeFileSync(join(repo,'settings.yaml'),lines.join(newline)+newline);git(repo,['add','.']);git(repo,['commit','-m','Two distant changes']);
  const working=('# locally inserted line'+newline).repeat(150)+lines.join(newline)+newline;writeFileSync(join(repo,'settings.yaml'),working);
  const head=git(repo,['rev-parse','HEAD']),index=git(repo,['write-tree']);
  await connectRealCore(page,join(folder,`edit-location-${layout}-${ending}.json`));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();
  await page.locator('.commit-row').filter({hasText:'Two distant changes'}).click();
  const dock=page.locator('.commit-diff-dock');await dock.getByRole('button',{name:layout,exact:true}).click();
  const scroll=layout==='Unified'?dock.locator('.dock-code-scroll'):dock.getByRole('region',{name:'After code',exact:true});
  await scroll.evaluate(node=>{node.scrollTop=node.scrollHeight;node.dispatchEvent(new Event('scroll'));});
  await expect(dock.locator('code').filter({hasText:'setting_5102: "fix this value"'}).first()).toBeVisible();
  await dock.getByRole('button',{name:'Edit file',exact:true}).click();
  const editor=page.getByRole('region',{name:'Edit current working file',exact:true}),text=editor.getByRole('textbox',{name:'Edit current file content',exact:true});
  await expect(text).toBeFocused();await expect(editor.locator('.working-editor-pagination')).not.toContainText('Section 1 of');
  const caret=await text.evaluate(area=>({tail:area.value.slice(area.selectionStart),scroll:area.scrollTop,line:area.value.slice(0,area.selectionStart).split('\n').length-1,height:area.clientHeight}));
  expect(caret.tail).toMatch(/^setting_5102: "fix this value"/);expect(caret.scroll).toBeGreaterThan(0);
  expect(caret.line*24-caret.scroll).toBeGreaterThanOrEqual(0);expect(caret.line*24-caret.scroll).toBeLessThan(caret.height);
  await expect.poll(()=>editor.locator('.syntax-editor').evaluate(root=>Math.abs(root.querySelector('textarea')!.scrollTop-root.querySelector('pre')!.scrollTop))).toBeLessThan(2);
  await dock.screenshot({path:testInfo.outputPath('diff-edit-location.png')});
  await text.press('Home');await text.press('ArrowRight');const selection=await text.evaluate(area=>area.selectionStart);await text.press('x');
  await expect.poll(()=>text.evaluate(area=>area.selectionStart)).toBe(selection+1);
  await editor.getByRole('button',{name:'Back to diff',exact:true}).click();
  await scroll.evaluate(node=>{node.scrollTop=node.scrollHeight;node.dispatchEvent(new Event('scroll'));});
  await dock.getByRole('button',{name:'Resume file edit',exact:true}).click();
  await expect(text).toBeFocused();expect(await text.inputValue()).toContain('sxetting_5102');
  await editor.getByRole('button',{name:'Discard editor draft',exact:true}).click();
  expect(readFileSync(join(repo,'settings.yaml'),'utf8')).toBe(working);expect(git(repo,['rev-parse','HEAD'])).toBe(head);expect(git(repo,['write-tree'])).toBe(index);
});


test('footer remote dialog migrates fetch and push URLs with review, locale and repository scope',async({page},testInfo)=>{
 const repo=join(folder,'endpoint-migration');mkdirSync(repo);git(repo,['init','-b','main']);writeFileSync(join(repo,'file.txt'),'original\n');git(repo,['add','.']);git(repo,['commit','-m','Endpoint fixture']);
 const old='ssh://git@old.example.invalid:2424/team/project.git',destination='https://new.example.invalid/team/project.git';
 git(repo,['remote','add','origin',old]);git(repo,['config','remote.origin.pushurl','ssh://git@old-push.example.invalid/team/project.git']);git(repo,['remote','add','upstream','https://other.example.invalid/project.git']);
 git(repo,['update-ref','refs/remotes/origin/main','HEAD']);git(repo,['config','branch.main.remote','origin']);git(repo,['config','branch.main.merge','refs/heads/main']);
 writeFileSync(join(repo,'file.txt'),'staged\n');git(repo,['add','file.txt']);writeFileSync(join(repo,'file.txt'),'dirty\n');
 const head=git(repo,['rev-parse','HEAD']),index=git(repo,['write-tree']),config=readFileSync(join(repo,'.git/config'),'utf8'),refs=git(repo,['show-ref']);
 const calls:string[]=[];await connectRealCore(page,join(folder,'endpoint-migration.json'),command=>{calls.push(command);});await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();
 const footer=page.getByRole('button',{name:'Repository remote',exact:true});await expect(footer).toContainText('Remote: origin');await expect(footer).toHaveAttribute('title',new RegExp(':2424'));
 await footer.click();const dialog=page.getByRole('dialog',{name:'Edit remote endpoint',exact:true});const fetch=dialog.getByLabel('Fetch URLs (one per line)',{exact:true});
 await expect(fetch).toHaveValue(old);await expect(fetch).toBeFocused();await expect(dialog.getByLabel('Push URLs (one per line)',{exact:true})).toHaveValue('ssh://git@old-push.example.invalid/team/project.git');
 await fetch.fill(destination);await dialog.getByLabel('Use fetch URL for push',{exact:true}).check();
 await page.evaluate(async()=>{const {setLocale}=await import('/src/i18n.ts');setLocale('th');});await expect(page.getByRole('dialog',{name:'แก้ไขปลายทาง remote',exact:true}).getByLabel('URL สำหรับ fetch (หนึ่ง URL ต่อบรรทัด)',{exact:true})).toHaveValue(destination);
 await page.evaluate(async()=>{const {setLocale}=await import('/src/i18n.ts');setLocale('en');});await dialog.getByRole('button',{name:'Review remote change',exact:true}).click();
 const review=dialog.getByRole('region',{name:'Review remote endpoint',exact:true});await expect(review).toContainText(old);await expect(review).toContainText(destination);expect(readFileSync(join(repo,'.git/config'),'utf8')).toBe(config);
 await dialog.screenshot({path:testInfo.outputPath('remote-endpoint-review.png')});await dialog.getByRole('button',{name:'Save remote URLs',exact:true}).click();await expect(dialog).toHaveCount(0);await expect(footer).toBeFocused();await expect(footer).toContainText(destination);
 expect(git(repo,['remote','get-url','origin'])).toBe(destination);expect(git(repo,['remote','get-url','--push','origin'])).toBe(destination);expect(git(repo,['remote','get-url','upstream'])).toBe('https://other.example.invalid/project.git');
 expect(git(repo,['rev-parse','HEAD'])).toBe(head);expect(git(repo,['write-tree'])).toBe(index);expect(git(repo,['show-ref'])).toBe(refs);expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('dirty\n');expect(calls).not.toContain('auto_fetch');expect(calls).not.toContain('fetch_remote');expect(calls).not.toContain('push_branch');
 await footer.click();await expect(fetch).toHaveValue(destination);await dialog.getByLabel('Remote name',{exact:true}).selectOption('upstream');await expect(fetch).toHaveValue('https://other.example.invalid/project.git');await fetch.fill('https://cancel.example.invalid/project.git');await page.keyboard.press('Escape');await expect(dialog).toHaveCount(0);expect(git(repo,['remote','get-url','upstream'])).toBe('https://other.example.invalid/project.git');
});

test('remote endpoint dialog refuses stale confirmation and reloads external changes',async({page})=>{
 const repo=join(folder,'endpoint-stale');mkdirSync(repo);git(repo,['init','-b','main']);writeFileSync(join(repo,'file.txt'),'original\n');git(repo,['add','.']);git(repo,['commit','-m','Stale endpoint fixture']);git(repo,['remote','add','origin','https://old.example.invalid/a.git']);
 await connectRealCore(page,join(folder,'endpoint-stale.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.getByRole('button',{name:'Repository remote',exact:true}).click();
 const dialog=page.getByRole('dialog',{name:'Edit remote endpoint',exact:true}),fetch=dialog.getByLabel('Fetch URLs (one per line)',{exact:true});await expect(fetch).toHaveValue('https://old.example.invalid/a.git');await fetch.fill('https://github.com/example/fixture.git');
 await dialog.getByRole('button',{name:'Use SSH',exact:true}).click();
 await expect(fetch).toHaveValue('git@github.com:example/fixture.git');
 expect(git(repo,['remote','get-url','origin'])).toBe('https://old.example.invalid/a.git');
 await dialog.getByRole('button',{name:'Use HTTPS',exact:true}).click();
 await expect(fetch).toHaveValue('https://github.com/example/fixture.git');
 await fetch.fill('https://new.example.invalid/a.git');await dialog.getByRole('button',{name:'Review remote change',exact:true}).click();await expect(dialog.getByRole('button',{name:'Save remote URLs',exact:true})).toBeVisible();
 git(repo,['remote','set-url','origin','https://external.example.invalid/a.git']);await dialog.getByRole('button',{name:'Save remote URLs',exact:true}).click();await expect(dialog.getByRole('alert')).toContainText('Remote configuration changed.');expect(git(repo,['remote','get-url','origin'])).toBe('https://external.example.invalid/a.git');await expect(dialog.getByRole('button',{name:'Review remote change',exact:true})).toBeDisabled();
 await dialog.getByRole('button',{name:'Reload current remote URLs',exact:true}).click();await expect(fetch).toHaveValue('https://external.example.invalid/a.git');await dialog.getByRole('button',{name:'Cancel',exact:true}).click();await expect(dialog).toHaveCount(0);
});


test('push review identifies an older unpublished gitlink and opens branch review at that exact orphan commit',async({page},testInfo)=>{
 const source=join(folder,'history-child-source'),remote=join(folder,'history-child.git'),parent=join(folder,'history-parent'),parentRemote=join(folder,'history-parent.git');
 mkdirSync(source);git(source,['init','-b','main']);writeFileSync(join(source,'file.txt'),'base\n');git(source,['add','.']);git(source,['commit','-m','Child base']);git(source,['checkout','-b','unpublished']);writeFileSync(join(source,'file.txt'),'old history\n');git(source,['commit','-am','Required historical child']);const old=git(source,['rev-parse','HEAD']);git(source,['checkout','main']);writeFileSync(join(source,'file.txt'),'new history\n');git(source,['commit','-am','Published child latest']);const current=git(source,['rev-parse','HEAD']);git(folder,['init','--bare',remote]);git(remote,['symbolic-ref','HEAD','refs/heads/main']);git(source,['remote','add','origin',remote]);git(source,['push','origin','main']);
 mkdirSync(parent);git(parent,['init','-b','main']);git(parent,['-c','protocol.file.allow=always','submodule','add',remote,'dpfunction']);git(parent,['commit','-am','Parent base']);git(folder,['init','--bare',parentRemote]);git(parent,['remote','add','origin',parentRemote]);git(parent,['push','-u','origin','main']);const publishedParent=git(parent,['rev-parse','HEAD']);const child=join(parent,'dpfunction');git(child,['fetch',source,old]);git(child,['checkout','--detach',old]);git(parent,['add','dpfunction']);git(parent,['commit','-m','Intermediate historical pointer']);const middle=git(parent,['rev-parse','HEAD']);git(child,['checkout','main']);git(parent,['add','dpfunction']);git(parent,['commit','-m','Latest pointer already published']);
 const parentHead=git(parent,['rev-parse','HEAD']);const childIndex=git(child,['write-tree']);let branchOid='';await connectRealCore(page,join(folder,'history-diagnostic.json'),(command,args)=>{if(command==='preview_graph_action')branchOid=(args as {action:{oid:string}}).action.oid;});await page.goto('/');await page.getByLabel('Add an existing repository').fill(parent);await page.getByRole('button',{name:'Open',exact:true}).click();await page.locator('.push-current').click();await page.getByRole('button',{name:'Check destination & review',exact:true}).click();
 const help=page.getByRole('region',{name:'Submodule publication checks',exact:true});await expect(help).toContainText(old);await expect(help).toContainText(current);await expect(help).toContainText(middle);await expect(page.getByRole('button',{name:'Push reviewed branch',exact:true})).toBeDisabled();await page.locator('.graph-actions').screenshot({path:testInfo.outputPath('historical-submodule-preflight.png')});
 await help.getByRole('button',{name:`Review branch at required commit ${old.slice(0,8)}`,exact:true}).click();await expect(page.locator('.repo-picker')).toContainText('dpfunction');await expect(page.getByRole('complementary',{name:'Selected commit',exact:true}).locator('.full-sha')).toHaveText(old);await expect(page.locator('.graph-actions')).toContainText('Review a branch at the required historical submodule commit.');await page.getByLabel('New branch name',{exact:true}).fill('recovery/history');await page.getByRole('button',{name:'Review branch',exact:true}).click();await expect(page.getByRole('button',{name:'Create & open recovery/history',exact:true})).toBeVisible();expect(branchOid).toBe(old);expect(git(child,['branch','--show-current'])).toBe('main');expect(git(child,['rev-parse','HEAD'])).toBe(current);expect(git(child,['write-tree'])).toBe(childIndex);expect(git(child,['branch','--list','recovery/history'])).toBe('');expect(git(parent,['rev-parse','HEAD'])).toBe(parentHead);expect(git(parentRemote,['rev-parse','main'])).toBe(publishedParent);
 git(parent,['commit','--allow-empty','-m','External parent change']);await page.getByRole('button',{name:'Return to history-parent Push',exact:true}).click();await expect(page.locator('.repo-picker')).toContainText('history-parent');await expect(page.getByRole('alert').filter({hasText:'The parent branch changed.'})).toBeVisible();await expect(page.locator('.ref-manager')).toHaveCount(0);expect(git(parentRemote,['rev-parse','main'])).toBe(publishedParent);expect(git(child,['branch','--list','recovery/history'])).toBe('');
});

test('redirect error opens reviewed endpoint editing without automatically retrying fetch',async({page},testInfo)=>{
 const repo=join(folder,'redirect-help');mkdirSync(repo);git(repo,['init','-b','main']);git(repo,['commit','--allow-empty','-m','Redirect fixture']);git(repo,['remote','add','origin','https://host.example.invalid/group/project']);await connectRealCore(page,join(folder,'redirect-help.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();
 await page.evaluate(()=>{const state=window as unknown as {__TAURI_INTERNALS__:{invoke:(command:string,args:unknown)=>Promise<unknown>};diagnosticFetches?:number};const invoke=state.__TAURI_INTERNALS__.invoke;state.diagnosticFetches=0;state.__TAURI_INTERNALS__.invoke=(command,args)=>{if(command==='fetch_remote'){state.diagnosticFetches=(state.diagnosticFetches??0)+1;return Promise.reject({code:'git_redirect',message:'The Git server redirected this repository URL. Check the repository clone URL.'});}return invoke(command,args);};});
 await page.locator('.topbar .fetch-current').click();const help=page.getByRole('region',{name:'Resolve remote URL',exact:true});await expect(help).toBeVisible();await help.getByRole('button',{name:'Review remote URL…',exact:true}).click();const dialog=page.getByRole('dialog',{name:'Edit remote endpoint',exact:true});await expect(dialog.getByLabel('Fetch URLs (one per line)',{exact:true})).toHaveValue('https://host.example.invalid/group/project');await dialog.getByLabel('Fetch URLs (one per line)',{exact:true}).fill('https://host.example.invalid/group/project.git');await dialog.getByRole('button',{name:'Review remote change',exact:true}).click();await dialog.screenshot({path:testInfo.outputPath('redirect-endpoint-review.png')});await dialog.getByRole('button',{name:'Save remote URLs',exact:true}).click();await expect(dialog).toHaveCount(0);await expect(help).toHaveCount(0);expect(git(repo,['remote','get-url','origin'])).toBe('https://host.example.invalid/group/project.git');expect(await page.evaluate(()=>(window as unknown as {diagnosticFetches:number}).diagnosticFetches)).toBe(1);await expect(page.locator('.graph-actions').getByRole('button',{name:'Fetch',exact:true})).toBeEnabled();
});


test('saved file refresh failure retries reads without writing the file again',async({page})=>{
 const repo=join(folder,'saved-refresh');mkdirSync(repo);git(repo,['init','-b','main']);writeFileSync(join(repo,'file.txt'),'original\n');git(repo,['add','.']);git(repo,['commit','-m','Refresh fixture']);
 const head=git(repo,['rev-parse','HEAD']),index=git(repo,['write-tree']);
 await connectRealCore(page,join(folder,'saved-refresh.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.locator('.commit-row').filter({hasText:'Refresh fixture'}).click();await page.getByRole('button',{name:'Edit file',exact:true}).click();
 const editor=page.getByRole('region',{name:'Edit current working file',exact:true});await editor.getByRole('textbox',{name:'Edit current file content',exact:true}).fill('saved draft\n');
 await page.evaluate(()=>{const w=window as unknown as {__TAURI_INTERNALS__:{invoke:(c:string,a:unknown)=>Promise<unknown>};saveWrites:number;failRefresh:boolean};const invoke=w.__TAURI_INTERNALS__.invoke;w.saveWrites=0;w.failRefresh=false;w.__TAURI_INTERNALS__.invoke=async(c,a)=>{if(c==='save_working_file_text'){const result=await invoke(c,a);w.saveWrites++;w.failRefresh=true;return result;}if(c==='repository_snapshot'&&w.failRefresh)throw {code:'fixture',message:'Refresh unavailable'};return invoke(c,a);};});
 await editor.getByRole('button',{name:'Save working file',exact:true}).click();await expect(editor).toContainText('Working file saved.');await expect(editor.getByRole('button',{name:'Save working file',exact:true})).toHaveCount(0);await expect(editor.getByRole('button',{name:'Retry refresh',exact:true})).toBeEnabled();expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('saved draft\n');
 writeFileSync(join(repo,'file.txt'),'external edit after save\n');await page.evaluate(()=>(window as unknown as {failRefresh:boolean}).failRefresh=false);await editor.getByRole('button',{name:'Retry refresh',exact:true}).click();await expect(editor).toHaveCount(0);expect(readFileSync(join(repo,'file.txt'),'utf8')).toBe('external edit after save\n');expect(await page.evaluate(()=>(window as unknown as {saveWrites:number}).saveWrites)).toBe(1);expect(git(repo,['rev-parse','HEAD'])).toBe(head);expect(git(repo,['write-tree'])).toBe(index);
});

test('endpoint dialog requires explicit reduction of existing multiple URLs',async({page})=>{
 const repo=join(folder,'endpoint-multiple');mkdirSync(repo);git(repo,['init','-b','main']);git(repo,['commit','--allow-empty','-m','Multiple endpoint fixture']);git(repo,['remote','add','origin','https://old.example.invalid/a.git']);git(repo,['config','--add','remote.origin.url','https://second.example.invalid/a.git']);
 const config=readFileSync(join(repo,'.git/config'),'utf8');await connectRealCore(page,join(folder,'endpoint-multiple.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.getByRole('button',{name:'Repository remote',exact:true}).click();
 const dialog=page.getByRole('dialog',{name:'Edit remote endpoint',exact:true});await expect(dialog.getByLabel('Fetch URLs (one per line)',{exact:true})).toHaveValue('https://old.example.invalid/a.git\nhttps://second.example.invalid/a.git');await expect(dialog).toContainText('GitNova Push supports one destination.');await expect(dialog.getByRole('button',{name:'Review remote change',exact:true})).toBeDisabled();expect(readFileSync(join(repo,'.git/config'),'utf8')).toBe(config);
 await dialog.getByLabel('Fetch URLs (one per line)',{exact:true}).fill('https://new.example.invalid/a.git');await dialog.getByRole('button',{name:'Review remote change',exact:true}).click();await expect(dialog.getByRole('region',{name:'Review remote endpoint',exact:true})).toContainText('https://second.example.invalid/a.git');await dialog.getByRole('button',{name:'Save remote URLs',exact:true}).click();await expect(dialog).toHaveCount(0);expect(git(repo,['remote','get-url','--all','origin'])).toBe('https://new.example.invalid/a.git');
});

// Provider HTTP is simulated at the CI transport boundary. Repository identity,
// host matching, graph navigation and file/ref results still use the real core.
function ciNotificationRepo(name:string,origin='https://notify.example'){
 const repo=join(folder,name);mkdirSync(repo);git(repo,['init','-b','release']);
 writeFileSync(join(repo,'file.txt'),'base\n');git(repo,['add','.']);git(repo,['commit','-m','Notification base']);const base=git(repo,['rev-parse','HEAD']);
 writeFileSync(join(repo,'file.txt'),'release\n');git(repo,['commit','-am','Notification release']);const oid=git(repo,['rev-parse','HEAD']);git(repo,['remote','add','origin',`${origin}/team/project.git`]);
 return {repo,base,oid,origin};
}
function ciNotificationSnapshot(oid:string,origin:string,options:{id?:string;partial?:boolean;jobsPartial?:boolean;status?:string;jobs?:Array<{id:string;name:string;stage:string;status:string;allowFailure?:boolean|null}>}={}){
 const id=options.id??'46629';
 return {oid,origin,project:'team/project',checkedAt:Math.floor(Date.now()/1000),partial:options.partial??false,runs:[{id,sha:oid,reference:'release',source:'push',status:options.status??'manual',url:`${origin}/team/project/-/pipelines/${id}`,jobsPartial:options.jobsPartial??false,jobs:(options.jobs??[{id:'1',name:'deploy production',stage:'deploy',status:'manual',allowFailure:false},{id:'2',name:'preview environment',stage:'deploy',status:'manual',allowFailure:true},{id:'3',name:'legacy manual',stage:'deploy',status:'manual'}]).map(job=>({...job,runner:null,duration:null}))}]};
}
async function ciNotificationTransport(page:Page,state:string,profiles:Array<{origin:string}>,read:(command:string,args:any)=>unknown|Promise<unknown>){
 await connectRealCore(page,state);
 await page.exposeBinding('notificationCi',async(_source,command:string,args:any)=>read(command,args));
 await page.addInitScript(profiles=>{
  localStorage.setItem('gitnova.connections.v1',JSON.stringify(profiles.map((profile,index)=>({id:`notification-${index}`,label:`Fixture ${index}`,provider:'gitlab',origin:profile.origin,enabled:true}))));
  const w=window as unknown as {notificationCi:(c:string,a:unknown)=>Promise<unknown>;__TAURI_INTERNALS__:{invoke:(c:string,a:unknown)=>Promise<unknown>}};
  const invoke=w.__TAURI_INTERNALS__.invoke;
  w.__TAURI_INTERNALS__.invoke=(command,args)=>['pipelines','ci_summary','open_ci_url'].includes(command)?w.notificationCi(command,args):invoke(command,args);
 },profiles);
}
async function openNotificationRepo(page:Page,repo:string,first=true){
 if(!first)await page.keyboard.press('Control+o');await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();
}

test('CI notification bell retains current HEAD actions across graph selection, locale and refresh without duplicates',async({page},testInfo)=>{
 const fixture=ciNotificationRepo('ci-notification-actions');let reads=0;const opened:string[]=[];const commands:string[]=[];
 await ciNotificationTransport(page,join(folder,'ci-notification-actions.json'),[fixture],(command,args)=>{
  commands.push(command);if(command==='open_ci_url'){opened.push(args.url);return null;}
  if(command==='pipelines')reads++;
  const value=ciNotificationSnapshot(args.selection.oid,fixture.origin);if(command==='ci_summary')value.runs[0].jobs=[];return value;
 });
 await page.goto('/');await openNotificationRepo(page,fixture.repo);
 const bell=page.locator('.ci-actions-trigger');await expect(bell).toHaveAccessibleName('CI actions (3)');await bell.click();
 const panel=page.getByRole('region',{name:'CI actions',exact:true});await expect(panel.getByRole('heading',{name:'CI actions',exact:true})).toBeFocused();
 await expect(panel.locator('.ci-action')).toHaveCount(3);await expect(panel).toContainText('Manual job required');await expect(panel).toContainText('Optional manual job');await expect(panel).toContainText('Blocking requirements are not reported');
 await page.setViewportSize({width:1024,height:768});expect(await page.locator('.topbar').evaluate(node=>node.scrollWidth<=node.clientWidth)).toBe(true);const box=await panel.boundingBox();expect(box!.x).toBeGreaterThanOrEqual(0);expect(box!.x+box!.width).toBeLessThanOrEqual(1024);await page.setViewportSize({width:1360,height:900});
 await panel.screenshot({path:testInfo.outputPath('ci-actions-required-optional.png')});
 await panel.getByRole('button',{name:'Refresh CI actions',exact:true}).click();await expect.poll(()=>reads).toBe(2);await expect(panel.locator('.ci-action')).toHaveCount(3);
 await panel.getByRole('link',{name:'Open pipeline 46629',exact:true}).first().click();expect(opened).toEqual([`${fixture.origin}/team/project/-/pipelines/46629`]);
 await page.evaluate(async()=>{const {setLocale}=await import('/src/i18n.ts');setLocale('th');});await expect(page.getByRole('region',{name:'งาน CI ที่ต้องตรวจสอบ',exact:true})).toContainText('งาน manual ที่เลือกทำได้');await expect(bell).toHaveAccessibleName('งาน CI ที่ต้องตรวจสอบ (3)');
 await page.evaluate(async()=>{const {setLocale}=await import('/src/i18n.ts');setLocale('en');});await page.keyboard.press('Escape');await expect(panel).toHaveCount(0);await expect(bell).toBeFocused();
 await page.locator('.commit-row').filter({hasText:'Notification base'}).click();await page.locator('.history-scroll').evaluate(node=>{node.scrollTop=node.scrollHeight;node.dispatchEvent(new Event('scroll'));});await expect(bell).toHaveAccessibleName('CI actions (3)');
 await bell.click();await panel.getByRole('button',{name:'View commit',exact:true}).first().click();await expect(panel).toHaveCount(0);await expect(page.getByRole('complementary',{name:'Selected commit',exact:true}).locator('.full-sha')).toHaveText(fixture.oid);
 expect(git(fixture.repo,['rev-parse','HEAD'])).toBe(fixture.oid);expect(git(fixture.repo,['status','--porcelain'])).toBe('');expect(commands.filter(command=>!['pipelines','ci_summary','open_ci_url'].includes(command))).toEqual([]);
});

test('CI notifications preserve qualified partial/error evidence and remove actions only after observed resolution',async({page})=>{
 const fixture=ciNotificationRepo('ci-notification-recovery');let phase:'full'|'partial'|'error'|'resolved'|'new'='full',reads=0;
 await ciNotificationTransport(page,join(folder,'ci-notification-recovery.json'),[fixture],(command,args)=>{
  if(command==='open_ci_url')return null;
  if(command==='ci_summary')return ciNotificationSnapshot(args.selection.oid,fixture.origin,{jobs:[]});
  reads++;if(phase==='error')throw Error('Provider temporarily unavailable');
  if(phase==='partial')return ciNotificationSnapshot(args.selection.oid,fixture.origin,{jobsPartial:true,jobs:[{id:'1',name:'deploy production',stage:'deploy',status:'running',allowFailure:false}]});
  if(phase==='resolved')return ciNotificationSnapshot(args.selection.oid,fixture.origin,{status:'success',jobs:[{id:'1',name:'deploy production',stage:'deploy',status:'success',allowFailure:false},{id:'2',name:'preview environment',stage:'deploy',status:'success',allowFailure:true},{id:'3',name:'legacy manual',stage:'deploy',status:'success'}]});
  if(phase==='new')return ciNotificationSnapshot(args.selection.oid,fixture.origin,{id:'46630',jobs:[{id:'4',name:'new deploy',stage:'deploy',status:'manual',allowFailure:false}]});
  return ciNotificationSnapshot(args.selection.oid,fixture.origin);
 });
 await page.goto('/');await openNotificationRepo(page,fixture.repo);await expect(page.locator('.ci-actions-trigger')).toHaveAccessibleName('CI actions (3)');await page.locator('.ci-actions-trigger').click();const panel=page.getByRole('region',{name:'CI actions',exact:true});
 const refresh=async()=>{const before=reads;await panel.getByRole('button',{name:'Refresh CI actions',exact:true}).click();await expect.poll(()=>reads).toBe(before+1);await expect(panel.getByRole('button',{name:'Refresh CI actions',exact:true})).toBeEnabled();};
 phase='partial';await refresh();await expect(panel.locator('.ci-action')).toHaveCount(2);await expect(panel).toContainText('CI action coverage is incomplete.');await expect(panel).toContainText('Cached CI evidence.');await expect(panel).not.toContainText('deploy production');
 phase='error';await refresh();await expect(panel).toContainText('CI actions unavailable.');await expect(panel.locator('.ci-action')).toHaveCount(2);await expect(panel).not.toContainText('No manual or blocked');
 phase='new';await refresh();await expect(panel.locator('.ci-action')).toHaveCount(1);await expect(panel).toContainText('new deploy');await expect(panel).not.toContainText('legacy manual');
 phase='resolved';await refresh();await expect(panel.locator('.ci-action')).toHaveCount(0);await expect(panel).toContainText('No manual or blocked CI actions found');await expect(page.locator('.ci-actions-trigger')).toHaveAccessibleName('CI actions (0)');
});

test('CI notifications stop polling while hidden and clear on HEAD, remote and account changes',async({page})=>{
 const fixture=ciNotificationRepo('ci-notification-scope');let reads=0;
 await ciNotificationTransport(page,join(folder,'ci-notification-scope.json'),[fixture],(command,args)=>{
  if(command==='open_ci_url')return null;if(command==='pipelines')reads++;
  return ciNotificationSnapshot(args.selection.oid,fixture.origin,{jobs:command==='pipelines'?[{id:'1',name:'deploy production',stage:'deploy',status:'manual',allowFailure:false}]:[]});
 });
 await page.clock.install();await page.goto('/');await openNotificationRepo(page,fixture.repo);await page.clock.fastForward(1000);await expect(page.locator('.ci-actions-trigger')).toHaveAccessibleName('CI actions (1)');
 await page.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,get:()=>true});document.dispatchEvent(new Event('visibilitychange'));});const before=reads;await page.clock.fastForward(180000);expect(reads).toBe(before);
 await page.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,get:()=>false});document.dispatchEvent(new Event('visibilitychange'));});await page.clock.fastForward(2500);await expect.poll(()=>reads).toBe(before+1);
 git(fixture.repo,['commit','--allow-empty','-m','New current HEAD']);const head=git(fixture.repo,['rev-parse','HEAD']);await page.locator('.topbar .refresh').click();await expect(page.locator('.commit-row').filter({hasText:'New current HEAD'})).toBeVisible();await expect(page.locator('.ci-actions-trigger')).toHaveAccessibleName('CI actions (0)');await page.clock.fastForward(1000);await expect(page.locator('.ci-actions-trigger')).toHaveAccessibleName('CI actions (1)');await page.locator('.ci-actions-trigger').click();await expect(page.locator('.ci-actions-context')).toContainText(head.slice(0,8));
 git(fixture.repo,['remote','set-url','origin','https://unmatched.example/team/project.git']);await page.evaluate(()=>window.dispatchEvent(new Event('gitnova-remotes-changed')));await expect(page.locator('.ci-actions-trigger')).toHaveAccessibleName('CI actions (0)');await page.clock.fastForward(1000);await expect(page.getByRole('region',{name:'CI actions',exact:true})).toContainText('No matching GitLab connection');
 git(fixture.repo,['remote','set-url','origin',`${fixture.origin}/team/project.git`]);await page.evaluate(()=>window.dispatchEvent(new Event('gitnova-remotes-changed')));await page.clock.fastForward(1000);await expect(page.locator('.ci-actions-trigger')).toHaveAccessibleName('CI actions (1)');
 await page.evaluate(()=>{localStorage.setItem('gitnova.connections.v1','[]');window.dispatchEvent(new Event('gitnova-ci-config'));});await expect(page.locator('.ci-actions-trigger')).toHaveAccessibleName('CI actions (0)');await expect(page.getByRole('region',{name:'CI actions',exact:true})).toContainText('Manage host connections in Settings.');const stopped=reads;await page.clock.fastForward(180000);expect(reads).toBe(stopped);
});

test('late CI notification reads cannot cross repositories or restore disconnected account data',async({page})=>{
 const a=ciNotificationRepo('ci-notification-company-a','https://notify-a.example'),b=ciNotificationRepo('ci-notification-company-b','https://notify-b.example');let release!:()=>void;let held=false,holdB=false,heldB=false;let releaseB:(()=>void)|undefined;const origins:string[]=[];
 await ciNotificationTransport(page,join(folder,'ci-notification-late.json'),[a,b],async(command,args)=>{
  if(command==='open_ci_url')return null;
  if(command==='pipelines'){
   origins.push(args.selection.origin);
   if(args.selection.origin===a.origin&&!held){held=true;await new Promise<void>(resolve=>{release=resolve;});}
   if(args.selection.origin===b.origin&&holdB){heldB=true;await new Promise<void>(resolve=>{releaseB=resolve;});}
  }
  return ciNotificationSnapshot(args.selection.oid,args.selection.origin,{jobs:command==='pipelines'?[{id:'1',name:args.selection.origin===a.origin?'Company A deploy':'Company B deploy',stage:'deploy',status:'manual',allowFailure:false}]:[]});
 });
 try{
  await page.goto('/');await openNotificationRepo(page,a.repo);await expect.poll(()=>held).toBe(true);await openNotificationRepo(page,b.repo,false);release();await expect(page.locator('.ci-actions-trigger')).toHaveAccessibleName('CI actions (1)');await page.locator('.ci-actions-trigger').click();const panel=page.getByRole('region',{name:'CI actions',exact:true});await expect(panel).toContainText('Company B deploy');await expect(panel).not.toContainText('Company A deploy');await expect(panel.getByRole('link',{name:'Open pipeline 46629',exact:true})).toHaveAttribute('href',`${b.origin}/team/project/-/pipelines/46629`);expect(origins).toContain(b.origin);
  holdB=true;await panel.getByRole('button',{name:'Refresh CI actions',exact:true}).click();await expect.poll(()=>heldB).toBe(true);
  await page.evaluate(()=>{localStorage.setItem('gitnova.connections.v1','[]');window.dispatchEvent(new Event('gitnova-ci-config'));});releaseB?.();await expect(panel.locator('.ci-action')).toHaveCount(0);await expect(page.locator('.ci-actions-trigger')).toHaveAccessibleName('CI actions (0)');
 }finally{release?.();releaseB?.();}
});


test('workspace rename preserves identity and selection across case changes, cancel, locale and restart',async({page},testInfo)=>{
 const state=join(folder,'workspace-rename.json');await connectRealCore(page,state);await page.goto('/');
 await page.getByLabel('Add an existing repository').fill(repository);await page.getByRole('button',{name:'Open',exact:true}).click();await expect(page.locator('.commit-row').first()).toBeVisible();
 await page.keyboard.press('Control+o');const picker=page.locator('.picker-menu');const before=JSON.parse(readFileSync(state,'utf8')) as Catalog;
 const active=before.workspaces.find(w=>w.id===before.activeWorkspaceId)!;const renamed=active.name===active.name.toUpperCase()?active.name.toLowerCase():active.name.toUpperCase();
 await picker.getByRole('button',{name:'Rename workspace',exact:true}).click();const name=picker.getByLabel('Workspace name',{exact:true});await expect(name).toBeFocused();await name.fill('   ');await expect(picker.getByRole('button',{name:'Save workspace name',exact:true})).toBeDisabled();
 await name.fill('Cancelled name');await name.press('Escape');await expect(name).toHaveCount(0);await expect(picker).toBeVisible();await expect(picker.getByRole('button',{name:'Rename workspace',exact:true})).toBeFocused();
 await picker.getByRole('button',{name:'Rename workspace',exact:true}).click();await name.fill(renamed);await picker.locator('.workspace-selector').screenshot({path:testInfo.outputPath('workspace-rename.png')});await name.press('Enter');await expect(picker.locator('.workspace-selector').getByRole('status')).toHaveText('Workspace renamed.');await expect(picker.getByRole('button',{name:'Rename workspace',exact:true})).toBeFocused();await expect(picker.locator('#workspace option:checked')).toHaveText(renamed);
 const after=JSON.parse(readFileSync(state,'utf8')) as Catalog;const expected=structuredClone(before);expected.workspaces.find(w=>w.id===active.id)!.name=renamed;expect(after).toEqual(expected);
 await page.reload();await expect(page.locator('.commit-row').first()).toBeVisible();await page.keyboard.press('Control+o');await expect(picker.locator('#workspace option:checked')).toHaveText(renamed);
 await picker.getByRole('button',{name:'Rename workspace',exact:true}).click();await name.fill('โค้ด');await changeLanguageThroughSettings(page,'th');await expect(picker.getByLabel('ชื่อเวิร์กสเปซ',{exact:true})).toHaveValue('โค้ด');await picker.getByRole('button',{name:'บันทึกชื่อเวิร์กสเปซ',exact:true}).click();await expect(picker.locator('.workspace-selector').getByRole('status')).toHaveText('เปลี่ยนชื่อเวิร์กสเปซแล้ว');expect(JSON.parse(readFileSync(state,'utf8')).workspaces.find((w:{id:string})=>w.id===active.id).selectedId).toBe(active.selectedId);
});

test('workspace rename keeps the draft and prior label when persistence fails and retries once',async({page})=>{
 const state=join(folder,'workspace-rename-failure.json');let attempts=0;
 await connectRealCore(page,state,(command)=>{if(command==='rename_workspace'&&attempts++===0)throw Error('Simulated catalog write failure');});await page.goto('/');
 await page.getByLabel('Add an existing repository').fill(repository);await page.getByRole('button',{name:'Open',exact:true}).click();await expect(page.locator('.commit-row').first()).toBeVisible();await page.keyboard.press('Control+o');const picker=page.locator('.picker-menu');const original=await picker.locator('#workspace option:checked').textContent();
 await picker.getByRole('button',{name:'Rename workspace',exact:true}).click();const name=picker.getByLabel('Workspace name',{exact:true});await name.fill('Code');await picker.getByRole('button',{name:'Save workspace name',exact:true}).click();await expect(picker.getByRole('alert')).toContainText('Simulated catalog write failure');await expect(name).toHaveValue('Code');await expect(picker.locator('#workspace option:checked')).toHaveText(original!);
 await picker.getByRole('button',{name:'Save workspace name',exact:true}).click();await expect(picker.locator('.workspace-selector').getByRole('status')).toHaveText('Workspace renamed.');expect(attempts).toBe(2);
});


function diffAuthorsRepo(name:string){
 const repo=join(folder,name);mkdirSync(repo);git(repo,['init','-b','main']);
 writeFileSync(join(repo,'code.ts'),'const unchanged = 1;\nconst prior = true;\nconst tail = 3;\n');git(repo,['add','.']);git(repo,['-c','user.name=Alice Origin','commit','-m','Original author evidence','--date=2024-05-07T09:49:00+07:00']);const before=git(repo,['rev-parse','HEAD']);
 writeFileSync(join(repo,'code.ts'),'const unchanged = 1;\nconst updated = true;\nconst tail = 3;\n');git(repo,['-c','user.name=ittipon.b','commit','-am','Update author evidence','--date=2025-05-07T09:49:00+07:00']);const after=git(repo,['rev-parse','HEAD']);return {repo,before,after};
}
test('diff line authors show exact before and after identities in both layouts and accessible commit details',async({page},testInfo)=>{
 const fixture=diffAuthorsRepo('diff-line-authors');let reads=0;
 await connectRealCore(page,join(folder,'diff-line-authors.json'),command=>{if(command==='investigate_history')reads++;});await page.goto('/');await page.getByLabel('Add an existing repository').fill(fixture.repo);await page.getByRole('button',{name:'Open',exact:true}).click();
 await page.locator('.commit-row').filter({hasText:'Update author evidence'}).click();await expect(page.locator('.patch-viewport')).toBeVisible();await expect(page.locator('.line-author')).toHaveCount(0);expect(reads).toBe(0);
 await page.getByRole('button',{name:'Line authors',exact:true}).click();const before=page.getByRole('region',{name:'Before code',exact:true}),after=page.getByRole('region',{name:'After code',exact:true});
 await expect(before.locator('.split-cell.remove .line-author')).toContainText('Alice Origin');await expect(after.locator('.split-cell.add .line-author')).toContainText('ittipon.b');await expect(after.locator('.split-cell.context .line-author').first()).toContainText('Alice Origin');expect(reads).toBe(2);
 await after.locator('.split-cell.add .line-author').hover();const tooltip=page.getByRole('tooltip',{name:'Line authorship details',exact:true});await expect(tooltip).toContainText('Update author evidence');await expect(tooltip).toContainText(fixture.after.slice(0,12));await expect(tooltip).toContainText('2025');const authorBox=await after.locator('.split-cell.add .line-author').boundingBox(),tipBox=await tooltip.boundingBox();expect(Math.min(Math.abs(tipBox!.y-(authorBox!.y+authorBox!.height)),Math.abs(authorBox!.y-(tipBox!.y+tipBox!.height)))).toBeLessThanOrEqual(12);await tooltip.screenshot({path:testInfo.outputPath('line-author-details.png')});await page.keyboard.press('Escape');await expect(tooltip).toHaveCount(0);
 await page.getByRole('button',{name:'Unified',exact:true}).click();await expect(page.locator('.dock-unified-row.remove .line-author')).toContainText('Alice Origin');await expect(page.locator('.dock-unified-row.add .line-author')).toContainText('ittipon.b');expect(reads).toBe(2);
 await page.locator('.dock-unified-row.add .line-author').focus();await page.keyboard.press('Enter');await expect(tooltip).toContainText('After revision');await page.keyboard.press('Escape');await expect(page.locator('.dock-unified-row.add .line-author')).toBeFocused();
 await page.locator('.dock-patch').screenshot({path:testInfo.outputPath('diff-line-authors.png')});
 await page.evaluate(async()=>{const {setLocale}=await import('/src/i18n.ts');setLocale('th');});await expect(page.getByRole('button',{name:'คนแก้แต่ละบรรทัด',exact:true})).toHaveAttribute('aria-pressed','true');await expect(page.locator('.dock-unified-row.add .line-author')).toContainText(/เดือน|ปี/);
 await page.getByRole('button',{name:'คนแก้แต่ละบรรทัด',exact:true}).click();await expect(page.locator('.line-author')).toHaveCount(0);expect(git(fixture.repo,['rev-parse','HEAD'])).toBe(fixture.after);expect(git(fixture.repo,['status','--porcelain'])).toBe('');
});

test('diff line authors report unavailable blame, retry safely and refresh scope on root commit selection',async({page})=>{
 const fixture=diffAuthorsRepo('diff-line-authors-recovery');git(fixture.repo,['config','blame.ignoreRevsFile','missing-fixture-ignore']);
 await connectRealCore(page,join(folder,'diff-line-authors-recovery.json'));await page.goto('/');await page.getByLabel('Add an existing repository').fill(fixture.repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.locator('.commit-row').filter({hasText:'Update author evidence'}).click();await expect(page.locator('.patch-viewport')).toBeVisible();await page.getByRole('button',{name:'Line authors',exact:true}).click();
 await expect(page.locator('.line-authors-status')).toContainText('Configured blame ignore files');await expect(page.locator('.line-author')).toHaveCount(0);git(fixture.repo,['config','--unset-all','blame.ignoreRevsFile']);await page.getByRole('button',{name:'Retry line authors',exact:true}).click();await expect(page.locator('.split-cell.add .line-author')).toContainText('ittipon.b');
 await page.locator('.commit-row').filter({hasText:'Original author evidence'}).click();await expect(page.locator('.split-cell.add .line-author').first()).toContainText('Alice Origin');await expect(page.locator('.line-author').filter({hasText:'ittipon.b'})).toHaveCount(0);expect(git(fixture.repo,['rev-parse','HEAD'])).toBe(fixture.after);expect(git(fixture.repo,['status','--porcelain'])).toBe('');
});


test('diff line authors discard an in-flight previous commit and cancel its remaining batch',async({page})=>{
 const fixture=diffAuthorsRepo('diff-line-authors-late');let held=false,release:(()=>void)|undefined;const sources:string[]=[];
 await connectRealCore(page,join(folder,'diff-line-authors-late.json'),async(command,args)=>{
  if(command!=='investigate_history')return;const request=(args as {request:{source:string}}).request;sources.push(request.source);
  if(!held){held=true;await new Promise<void>(resolve=>{release=resolve;});}
 });
 try{
  await page.goto('/');await page.getByLabel('Add an existing repository').fill(fixture.repo);await page.getByRole('button',{name:'Open',exact:true}).click();await page.locator('.commit-row').filter({hasText:'Update author evidence'}).click();await expect(page.locator('.patch-viewport')).toBeVisible();await page.getByRole('button',{name:'Line authors',exact:true}).click();await expect.poll(()=>held).toBe(true);
  await page.locator('.commit-row').filter({hasText:'Original author evidence'}).click();await expect(page.locator('.commit-row.selected')).toContainText('Original author evidence');release?.();
  await expect(page.locator('.split-cell.add .line-author').first()).toContainText('Alice Origin');await expect(page.locator('.line-author').filter({hasText:'ittipon.b'})).toHaveCount(0);expect(sources).not.toContain(fixture.after);expect(git(fixture.repo,['rev-parse','HEAD'])).toBe(fixture.after);
 }finally{release?.();}
});

test('production hotfix parks release for UAT and resumes it with the tested fix', async ({ page }) => {
  test.setTimeout(180000);
  const repo = join(folder, 'hotfix-repo');
  const worktree = join(folder, 'hotfix-worktree');
  mkdirSync(repo);
  git(repo, ['init', '-b', 'main']);
  writeFileSync(join(repo, 'service.txt'), 'production\n');
  git(repo, ['add', '.']); git(repo, ['commit', '-m', 'Production baseline']);
  git(repo, ['tag', '-a', 'v1', '-m', 'deployed']);
  writeFileSync(join(repo, 'next.txt'), 'parked work');
  git(repo, ['add', '.']); git(repo, ['commit', '-m', 'Upcoming release']);
  const saved = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['remote', 'add', 'origin', join(folder, 'offline-remote')]);
  git(repo, ['update-ref', 'refs/remotes/origin/release', saved]);
  writeFileSync(join(repo, 'draft.txt'), 'uncommitted');
  await connectRealCore(page, join(folder, 'hotfix-catalog.json')); await page.goto('/');
  await page.getByLabel('Add an existing repository').fill(repo);
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  const open = async () => {
    await page.getByRole('button', { name: /Production baseline/ }).first().click({button:'right'});
    await page.getByRole('menuitem', {name:'Production hotfix · v1…', exact:true}).click();
  };
  await open();
  await expect(page.getByLabel('Branch name', {exact:true})).toHaveValue('hotfix/v1');
  await page.getByLabel('New folder (absolute path)').fill(worktree);
  await page.getByRole('button',{name:'Review worktree',exact:true}).click();
  await page.getByRole('button',{name:'Create worktree',exact:true}).click();
  await expect(page.getByText('Worktree created; open it from Related repositories',{exact:true})).toBeVisible();
  writeFileSync(join(worktree, 'service.txt'), 'fixed\n');
  git(worktree, ['commit','-am','Fix service']);
  await page.reload(); await open();
  await page.getByRole('button',{name:'Preview UAT snapshot'}).click();
  await expect(page.getByRole('button',{name:'Create review branch'})).toBeEnabled();
  git(repo,['update-ref','refs/remotes/origin/release',git(repo,['rev-parse','v1^{commit}']),saved]);
  await page.getByRole('button',{name:'Create review branch'}).click();
  await expect(page.getByRole('alert').filter({hasText:'Preview again'}).first()).toBeVisible();
  expect(git(repo,['branch','--list','uat-hotfix/*'])).toBe('');
  git(repo,['update-ref','refs/remotes/origin/release',saved]);
  await page.getByRole('button',{name:'Preview UAT snapshot'}).click();
  await page.getByRole('button',{name:'Create review branch'}).click();
  await expect(page.getByLabel('UAT deployment')).toBeVisible();
  const uat = git(repo,['rev-parse','uat-hotfix/origin/v1']);
  git(repo,['branch','-D','uat-hotfix/origin/v1']);
  expect(git(repo,['rev-parse',uat+'^1'])).toBe(saved);
  expect(git(repo,['ls-tree','--name-only',uat])).toBe('service.txt');
  git(repo,['update-ref','refs/remotes/origin/release',uat,saved]);
  git(repo,['tag','-a','v1.0.1',uat,'-m','tested']);
  await page.reload(); await open();
  await page.getByRole('button',{name:'Check release against hotfix'}).click();
  await expect(page.getByRole('button',{name:'UAT passed · review new tag'})).toBeVisible();
  await page.getByLabel('UAT deployment').selectOption('jenkins');
  await expect(page.getByText(/Open the Jenkins job/)).toBeVisible();
  await page.getByLabel('Deployed production tag').selectOption('v1.0.1');
  await page.getByLabel('I verified UAT and production for this commit.').check();
  await page.getByRole('button',{name:'Preview restored release'}).click();
  await page.getByRole('button',{name:'Create review branch'}).click();
  await expect(page.getByText(/open a request into release to resume/)).toBeVisible();
  expect(git(repo,['show','resume-release/origin/v1:next.txt'])).toBe('parked work');
  expect(git(repo,['show','resume-release/origin/v1:service.txt'])).toBe('fixed');
  expect(git(repo,['rev-parse','HEAD'])).toBe(saved);
  expect(readFileSync(join(repo,'draft.txt'),'utf8')).toBe('uncommitted');
});

test('hotfix restoration stops on conflicting release work and retains its checkpoint', async ({page}) => {
  const repo = join(folder,'hotfix-conflict');
  mkdirSync(repo); git(repo,['init','-b','release']);
  const file = join(repo,'service.txt');
  writeFileSync(file,'base\n'); git(repo,['add','.']); git(repo,['commit','-m','Conflict baseline']);
  git(repo,['tag','v2']);
  writeFileSync(file,'release edits\n'); git(repo,['commit','-am','Park this release']);
  const saved = git(repo,['rev-parse','HEAD']);
  git(repo,['switch','-c','hotfix/v2','v2']);
  writeFileSync(file,'hotfix edits\n'); git(repo,['commit','-am','Production fix']);
  git(repo,['switch','release']);
  git(repo,['remote','add','origin',join(folder,'offline-remote')]);
  git(repo,['update-ref','refs/remotes/origin/release',saved]);
  await connectRealCore(page, join(folder,'hotfix-conflict-catalog.json')); await page.goto('/');
  await page.getByLabel('Add an existing repository').fill(repo);
  await page.getByRole('button',{name:'Open',exact:true}).click();
  const open = async () => {
    await page.getByRole('button',{name:/Conflict baseline/}).first().click({button:'right'});
    await page.getByRole('menuitem',{name:'Production hotfix · v2…'}).click();
  };
  await open();
  await page.getByRole('button',{name:'Preview UAT snapshot'}).click();
  await page.getByRole('button',{name:'Create review branch'}).click();
  await expect(page.getByLabel('UAT deployment')).toBeVisible();
  await page.getByRole('button',{name:'Check release against hotfix'}).click();
  await expect(page.getByRole('alert').filter({hasText:'Its files must match'})).toBeVisible();
  const uat = git(repo,['rev-parse','uat-hotfix/origin/v2']);
  git(repo,['update-ref','refs/remotes/origin/release',uat,saved]);
  git(repo,['tag','v2.0.1',uat]);
  await page.reload(); await open();
  await page.getByLabel('Deployed production tag').selectOption('v2.0.1');
  await page.getByLabel('I verified UAT and production for this commit.').check();
  await page.getByRole('button',{name:'Preview restored release'}).click();
  await expect(page.getByRole('alert').filter({hasText:'conflicts with saved release work'})).toBeVisible();
  expect(git(repo,['rev-parse','refs/gitnova/hotfix/origin/v2/uat^1'])).toBe(saved);
  expect(git(repo,['branch','--list','resume-release/*'])).toBe('');
  expect(readFileSync(file,'utf8')).toBe('release edits\n');
});

test('workspace releases retain manual confirmation and calendar history after renaming an environment', async ({page})=>{
 const repo=join(folder,'release-view-fixture');mkdirSync(repo);git(repo,['init','-b','main']);
 writeFileSync(join(repo,'file'),'release');git(repo,['add','.']);git(repo,['commit','-m','Release overview']);
 git(repo,['remote','add','origin','https://example.invalid/team/release-view.git']);
 const sha=git(repo,['rev-parse','HEAD']);git(repo,['update-ref','refs/remotes/origin/release',sha]);
 await connectRealCore(page,join(folder,'releases-state.json'));await page.goto('/');
 await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();
 await page.getByRole('button',{name:'Releases',exact:true}).click();
 await page.getByRole('button',{name:'Confirm UAT version'}).click();
 await page.getByLabel('Deployed version').fill('v1.2.3');
 const filterReleases=page.locator('.releases-page').getByRole('searchbox');
 await filterReleases.fill('no-such-repository');
 await expect(page.getByLabel('Deployed version')).toHaveValue('v1.2.3');
 await filterReleases.press('Escape');
 await expect(filterReleases).toHaveValue('');
 await page.getByLabel('Build or deployment URL').fill('https://ci.example.invalid/job/service/5/');
 await page.getByLabel('Confirmed by',{exact:true}).fill('Release operator');
 await page.getByRole('button',{name:'Save confirmation'}).click();
 await expect(page.locator('.release-row')).toContainText('v1.2.3');
 await page.getByRole('button',{name:'Settings',exact:true}).click();
 await page.getByLabel('Environment 2',{exact:true}).fill('Customer QA');
 await page.getByRole('button',{name:'Save environments'}).click();
 await page.getByRole('button',{name:'Close settings'}).click();
 await expect(page.locator('.release-detail section').filter({has:page.getByRole('heading',{name:'Customer QA'})})).toContainText('v1.2.3');
 await page.getByRole('button',{name:'Release calendar'}).click();
 await page.getByLabel('Activity').selectOption('Manual confirmation');
 await page.getByLabel('Environment',{exact:true}).selectOption({label:'Customer QA'});
 await expect(page.locator('.calendar-detail li')).toHaveCount(1);
 await expect(page.locator('.calendar-detail li')).toContainText('v1.2.3');
});

test('release overview isolates repositories and workspaces without inferring environment CI from a branch',async({page},testInfo)=>{
  const state=join(folder,'release-overview-scope.json');
  await connectRealCore(page,state);await page.goto('/');
  for(const name of ['control-panel','jupyterhub']){
    const repo=join(folder,'overview-'+name);
    mkdirSync(repo);git(repo,['init','-b','main']);
    writeFileSync(join(repo,'file'),name);git(repo,['add','.']);git(repo,['commit','-m',name]);
    git(repo,['remote','add','origin','https://gitlab.example.invalid/team/'+name+'.git']);
    git(repo,['update-ref','refs/remotes/origin/release','HEAD']);
    if(name==='jupyterhub')await page.locator('.repo-picker').click();
    await page.getByLabel('Add an existing repository').fill(repo);
    await page.getByRole('button',{name:'Open',exact:true}).click();
    await expect(page.locator('.repo-picker')).toContainText(name);
  }
  // Supply transport fixtures for the two external services. Memberships, refs,
  // remote matching and workspace switches still use the native fixture core.
  await page.evaluate(async()=>{
    const {api}=await import('/src/api.ts');
    const {CONNECTIONS_KEY}=await import('/src/connection-store.ts');
    localStorage.setItem(CONNECTIONS_KEY,JSON.stringify([{id:'fixture',label:'Test GitLab',provider:'gitlab',origin:'https://gitlab.example.invalid',enabled:true}]));
    const catalog=await api.catalog();
    const id=catalog.workspaces[0].memberships.find((m:{name:string})=>m.name.endsWith('control-panel')).id;
    const sha='a'.repeat(40),base='https://gitlab.example.invalid/team/control-panel/-/';
    api.productionDeployment=async(m:string)=>m===id?{sha,tag:'v2.8.3',id:'184',url:base+'environments/1',finished:'2026-11-22T08:00:00Z'}:null;
    api.releasePipeline=async()=>{sessionStorage.setItem('release-ci-read','yes');return null;};
  });
  await page.getByRole('button',{name:'Releases',exact:true}).click();
  const control=page.getByRole('button',{name:/overview-control-panel.*v2.8.3/});
  await control.click();await expect(page.getByRole('button',{name:'GitLab deployment #184'})).toBeVisible();
  await page.screenshot({path:testInfo.outputPath('workspace-releases.png')});
  await expect(page.locator('.release-detail h3').filter({hasText:'UAT'})).toHaveText('UAT');
  await page.locator('.release-list').getByRole('button',{name:/overview-jupyterhub/}).click();
  await expect(page.locator('.release-detail')).not.toContainText('No release pipeline');
  expect(await page.evaluate(()=>sessionStorage.getItem('release-ci-read'))).toBeNull();
  await page.keyboard.press('Control+o');await page.getByLabel('New workspace name').fill('Empty release workspace');
  await page.getByRole('button',{name:'Create',exact:true}).click();await page.keyboard.press('Escape');
  await expect(page.getByText('No repositories in this workspace.')).toBeVisible();await expect(page.locator('.release-row')).toHaveCount(0);
});

test('Kustomize release images render the selected deploy commit and container',async({page},testInfo)=>{
  test.skip(spawnSync('kubectl',['version','--client']).status!==0 && spawnSync('kustomize',['version']).status!==0,'Requires a Kustomize renderer');
  const deploy=join(folder,'deploy-config');
  mkdirSync(deploy);
  git(deploy,['init','-b','main']);
  const digest='sha256:'+'a'.repeat(64);
  for(const env of ['base','overlays/uat','overlays/production'])mkdirSync(join(deploy,env),{recursive:true});
  writeFileSync(join(deploy,'base/kustomization.yaml'),'resources: [pod.yaml]\n');
  writeFileSync(join(deploy,'base/pod.yaml'),'apiVersion: v1\nkind: Pod\nmetadata: {name: web}\nspec:\n  containers:\n  - {name: web, image: "registry:5000/web:v1"}\n  - {name: logs, image: "logger:v9"}\n');
  const prod=join(deploy,'overlays/production/kustomization.yaml');
  writeFileSync(prod,'resources: [../../base]\nimages:\n- name: registry:5000/web\n  digest: '+digest+'\n');
  writeFileSync(join(deploy,'overlays/uat/kustomization.yaml'),'resources: [../../base]\npatches:\n- target: {kind: Pod, name: web}\n  patch: |\n    - op: replace\n      path: /spec/containers/0/image\n      value: registry:5000/web:uat-5\n');
  const commitAt=(date:string,message:string)=>{
    git(deploy,['add','.']);
    execFileSync('git',['-C',deploy,'-c','core.hooksPath=/dev/null','-c','commit.gpgsign=false','commit','-m',message],
      {env:{...process.env,GIT_AUTHOR_DATE:date,GIT_COMMITTER_DATE:date}});
  };
  const baseDate='2025-02-03T04:05:06+00:00',uatDate='2025-03-04T05:06:07+00:00';
  commitAt('2025-01-02T03:04:05+00:00','Release config');
  const patch=join(deploy,'overlays/uat/kustomization.yaml');
  writeFileSync(patch,readFileSync(patch,'utf8').replace('uat-5','uat-6'));
  commitAt('2025-01-15T12:00:00+00:00','Earlier rollout');
  const pod=join(deploy,'base/pod.yaml');
  writeFileSync(pod,readFileSync(pod,'utf8')+'# shared update\n');commitAt(baseDate,'Shared configuration');
  writeFileSync(patch,readFileSync(patch,'utf8').replace('uat-6','uat-7'));commitAt(uatDate,'UAT configuration');
  writeFileSync(join(deploy,'README.md'),'unrelated');commitAt('2025-04-05T06:07:08+00:00','Documentation');
  writeFileSync(prod,'resources: []\n');
  await connectRealCore(page,join(folder,'kustomize-release.json'));await page.goto('/');
  for(const repo of [repository,deploy]){
    if(repo===deploy)await page.locator('.repo-picker').click();
    await page.getByLabel('Add an existing repository').fill(repo);
    await page.getByRole('button',{name:'Open',exact:true}).click();
    await expect(page.locator('.repo-picker')).toContainText(repo===deploy?'deploy-config':'project-api');
  }
  await page.getByRole('button',{name:'Settings',exact:true}).click();
  await page.getByRole('button',{name:'Add environment'}).click();
  await page.getByLabel('Environment 4',{exact:true}).fill('Preview');
  await page.getByRole('button',{name:'Move Preview up'}).click();
  await page.getByRole('button',{name:'Move Preview up'}).click();
  await page.getByRole('button',{name:'Move UAT down'}).click();
  await page.getByRole('button',{name:'Save environments'}).click();
  await page.getByRole('button',{name:'Close settings'}).click();
  await page.getByRole('button',{name:'Releases',exact:true}).click();
  const row=page.locator('.release-row').filter({hasText:'project-api'});
  await row.click();
  await page.getByRole('button',{name:'Settings',exact:true}).click();
  await expect(page.getByRole('group',{name:'Visible environments'})).toBeVisible();
  await expect(page.getByRole('form',{name:'Repository commit identity'})).toHaveCount(0);
  await page.getByRole('button',{name:'Close settings'}).click();
  await page.getByRole('button',{name:'Configure release images'}).click();
  await page.getByLabel('Deploy repository').selectOption({label:'deploy-config'});
  await page.getByLabel('Deploy branch').selectOption('refs/heads/main');
  await page.getByLabel('Container name').fill('web');
  await page.getByLabel('Preview overlay').fill('overlays/uat');
  await page.getByLabel('SIT overlay').fill('overlays/production');
  await expect(page.locator('.releases-page header').getByRole('button',{name:'Refresh',exact:true})).toBeEnabled();
  await page.evaluate(async()=>{
    const {api}=await import('/src/api.ts');
    const read=api.remoteBranches;
    sessionStorage.setItem('release-branch-reads','0');
    api.remoteBranches=(...args:Parameters<typeof read>)=>{
      sessionStorage.setItem('release-branch-reads',String(Number(sessionStorage.getItem('release-branch-reads'))+1));
      return read(...args);
    };
  });
  await page.getByRole('button',{name:'Save image mapping'}).click();
  await expect(page.locator('.release-head span')).toHaveText(['Repository','SIT','Preview','Production','UAT']);
  await expect(row.locator(':scope > span').nth(0)).toContainText('sha256');
  await expect(row.locator(':scope > span').nth(1)).toContainText('uat-7');
  await expect(row.locator('time')).toHaveCount(4);
  await expect(row.locator('.config-date-latest')).toHaveCount(2);
  await expect(row.locator('.config-date-second')).toHaveCount(2);
  await expect(row.locator(':scope > span').nth(1)).toContainText('Latest config update');
  await expect(page.locator('.release-detail .config-date-latest')).toHaveCount(2);
  expect(Date.parse((await row.locator('time').nth(0).getAttribute('datetime'))!)).toBe(Date.parse(baseDate));
  expect(Date.parse((await row.locator('time').nth(1).getAttribute('datetime'))!)).toBe(Date.parse(uatDate));
  await expect(page.locator('.release-detail time')).toHaveCount(4);
  await expect(row).toContainText('uat-7');
  await row.click();
  const detail=page.locator('.release-detail');
  await expect(detail).toContainText(digest);
  await expect(detail).not.toContainText('No verified deployment');
  await expect(detail).not.toContainText('logger');
  expect(await page.evaluate(()=>sessionStorage.getItem('release-branch-reads'))).toBe('0');
  await page.getByRole('button',{name:'Configure release images'}).click();
  await page.evaluate(async()=>{
    const {api}=await import('/src/api.ts');
    const read=api.kustomizeImages;
    sessionStorage.setItem('image-reads','0');
    api.kustomizeImages=(...args:Parameters<typeof read>)=>{
      sessionStorage.setItem('image-reads','1');
      return read(...args);
    };
  });
  await page.getByRole('button',{name:'Save image mapping'}).click();
  await expect(page.getByRole('button',{name:'Configure release images'})).toHaveAttribute('aria-expanded','false');
  expect(await page.evaluate(()=>sessionStorage.getItem('image-reads'))).toBe('0');
  await expect(page.locator('.release-row').filter({hasText:'deploy-config'})).not.toContainText('From config');
  await page.getByRole('button',{name:'History',exact:true}).click();
  await page.getByRole('button',{name:'Releases',exact:true}).click();
  await expect(row).toContainText('uat-7');
  await expect(page.locator('.releases-page header').getByRole('button',{name:'Refresh',exact:true})).toBeEnabled();
  expect(await page.evaluate(()=>sessionStorage.getItem('image-reads'))).toBe('0');
  await page.getByRole('button',{name:'Release calendar'}).click();
  const calendar=page.locator('.release-calendar');
  const activeDay=calendar.locator('[data-heat]:is(button):not([data-heat="0"])').first();
  await activeDay.click();
  await expect(calendar.locator('.calendar-detail')).toContainText('uat-7');
  await calendar.getByLabel('Environment',{exact:true}).selectOption('Preview');
  await expect(activeDay).toHaveAttribute('data-heat','1');
  await expect(calendar.locator('.calendar-detail li')).toHaveCount(1);
  await expect(calendar.locator('.calendar-detail li')).toContainText('Preview');
  await calendar.getByRole('button',{name:'Previous month'}).click();
  await expect(calendar.locator('button[data-day]')).toHaveCount(28);
  await activeDay.click();
  await expect(calendar.locator('.calendar-detail li')).toContainText('uat-6');
  await expect(calendar.locator('.calendar-detail li')).toHaveCount(1);
  await calendar.getByRole('button',{name:'Previous month'}).click();
  const historicalDays=calendar.locator('button[data-day]:not([data-heat="0"])');
  await expect(historicalDays).toHaveCount(2);
  await historicalDays.first().click();
  await expect(calendar.locator('.calendar-detail li')).toContainText('uat-5');
  await historicalDays.last().click();
  await expect(calendar.locator('.calendar-detail li')).toContainText('uat-6');
  await calendar.getByRole('button',{name:'Next month'}).click();
  await calendar.getByRole('button',{name:'Next month'}).click();
  await activeDay.click();
  await expect(calendar.locator('.calendar-detail li')).toContainText('uat-7');
  await calendar.screenshot({path:testInfo.outputPath('release-calendar.png')});
  await calendar.getByLabel('Activity').selectOption('Deployment');
  await expect(calendar).toContainText('No matching records yet.');
  await expect(calendar.locator('button[data-heat]:not([data-heat="0"])')).toHaveCount(0);
});

test('Releases searches all pages and reuses visible repository reads',async({page})=>{
  test.setTimeout(150000);
  const {state,catalog}=pickerFixture('release-pages',[],12);
  const workspace=catalog.workspaces[0],members=workspace.memberships;
  const first=Math.floor(members.findIndex(m=>m.id===workspace.selectedId)/10);
  const visible=members.slice(first*10,first*10+10);
  const hidden=members.find(m=>!visible.includes(m) && !members.some(other=>other!==m && other.name.includes(m.name)))!;
  await connectRealCore(page,state);await page.goto('/');
  await expect(page.locator('.repo-picker')).toContainText('project-11');
  await page.evaluate(async()=>{
    const {api}=await import('/src/api.ts');
    const read=api.remoteBranches;
    api.remoteBranches=(id:string)=>{
      const ids=JSON.parse(sessionStorage.getItem('release-reads')??'[]');
      ids.push(id);sessionStorage.setItem('release-reads',JSON.stringify(ids));
      return read(id);
    };
  });
  await page.getByRole('button',{name:'Releases',exact:true}).click();
  const view=page.locator('.releases-page'),rows=view.locator('.release-row');
  const ready=view.getByRole('button',{name:'Refresh',exact:true});
  const reads=()=>page.evaluate(()=>JSON.parse(sessionStorage.getItem('release-reads')??'[]') as string[]);
  await expect(rows).toHaveCount(visible.length);await expect(ready).toBeEnabled();
  const initialReads=await reads();
  expect(new Set(initialReads)).toEqual(new Set(visible.map(m=>m.id)));
  const search=view.getByRole('searchbox');
  await search.fill(hidden.name.toUpperCase());await expect(rows).toHaveCount(1);
  await expect(view.locator('.release-filter-scope')).toContainText('Matches 1 of 12 · Fetch covers all 12');
  await search.press('ArrowDown');
  await expect(rows.first()).toBeFocused();
  await expect(view.locator('.release-detail h2')).toContainText(hidden.name);
  await expect(ready).toBeEnabled();expect(await reads()).toContain(hidden.id);
  await search.fill('[.*]');await expect(view.getByText('No matching repositories.')).toBeVisible();
  await search.fill('');await expect(rows).toHaveCount(10);await expect(ready).toBeEnabled();
  await view.getByLabel('Next repository page').click();await expect(rows).toHaveCount(2);await expect(ready).toBeEnabled();
  await view.getByLabel('Previous repository page').click();await expect(rows).toHaveCount(10);await expect(ready).toBeEnabled();
  expect((await reads()).slice(initialReads.length).sort()).toEqual(members.filter(m=>!visible.includes(m)).map(m=>m.id).sort());
  await search.fill('project-2');
  await view.getByRole('button',{name:'Open repository in History'}).click();
  await expect(page.locator('.repo-picker')).toContainText('project-2');
  await expect(view).toHaveCount(0);
  await expect(page.getByRole('button',{name:'History',exact:true})).toHaveAttribute('aria-pressed','true');
});

test('Fetch workspace spans filtered pages, shares mapped remotes and retries failures only',async({page})=>{
  test.setTimeout(150000);
  const {state,catalog,paths}=pickerFixture('fetch-workspace',[],12);
  const byName=(name:string)=>catalog.workspaces[0].memberships.find(m=>m.name===name)!;
  const deploy=byName('project-0');
  const missing=join(folder,'workspace-fetch-later.git');
  git(paths[0],['remote','add','deploy',paths[1]]);
  git(paths[3],['remote','add','origin',missing]);
  writeFileSync(join(paths[0],'untracked'),'keep');
  const head=git(paths[0],['rev-parse','HEAD']);
  await connectRealCore(page,state);
  await page.goto('/');
  await page.evaluate(async({deployId,apps})=>{
    const {api}=await import('/src/api.ts');
    for(const app of apps)localStorage.setItem('gitnova.release.kustomize.'+app,JSON.stringify({
      deployId,reference:'refs/remotes/deploy/main',container:'api',overlays:{}
    }));
    const fetch=api.autoFetch;
    api.autoFetch=(id:string,remote?:string)=>{
      const calls=JSON.parse(sessionStorage.getItem('workspace-fetch-calls')??'[]');
      calls.push([id,remote]);sessionStorage.setItem('workspace-fetch-calls',JSON.stringify(calls));
      return fetch(id,remote);
    };
  },{deployId:deploy.repositoryId,apps:[byName('project-1').repositoryId,byName('project-2').repositoryId]});
  await page.getByRole('button',{name:'Releases',exact:true}).click();
  const view=page.locator('.releases-page'),search=view.getByRole('searchbox');
  await search.fill('project-2');
  await view.getByRole('button',{name:'Fetch workspace'}).click();
  const retry=view.getByRole('button',{name:'Retry failed'});
  await expect(retry).toBeEnabled();
  await expect(view).toContainText('Processed 12 of 12 repositories');
  await expect(view.getByRole('progressbar')).toHaveCount(0);
  const calls=()=>page.evaluate(()=>JSON.parse(sessionStorage.getItem('workspace-fetch-calls')??'[]'));
  const initial=await calls();
  expect(initial.filter(([id]:string[])=>id===deploy.id)).toEqual([[deploy.id,'deploy']]);
  expect(git(paths[0],['rev-parse','refs/remotes/deploy/main'])).toBe(git(paths[1],['rev-parse','HEAD']));
  expect(git(paths[0],['rev-parse','HEAD'])).toBe(head);
  expect(readFileSync(join(paths[0],'untracked'),'utf8')).toBe('keep');
  git(paths[3],['clone','--bare',paths[1],missing]);
  await retry.click();
  await expect(view).toContainText('Processed 1 of 1 repositories');
  await expect(retry).toHaveCount(0);
  await expect(view.getByRole('button',{name:'Dismiss fetch summary'})).toBeVisible();
  expect((await calls()).slice(initial.length)).toEqual([[byName('project-3').id,'origin']]);
  await expect(search).toHaveValue('project-2');
  await expect(view.locator('.release-detail h2')).toContainText('project-2');
  await expect(view.locator('.workspace-fetch-result')).toHaveCount(0,{timeout:8000});
});

test('project members follows the selected GitLab remote and filters the roster',async({page})=>{
  const repo=join(folder,'members-project');
  git(folder,['clone',repository,repo]);
  git(repo,['remote','set-url','origin','https://git.example/team/members-project.git']);
  await connectRealCore(page,join(folder,'members-workspace.json'));
  await page.addInitScript(()=>{
    localStorage.setItem('gitnova.connections.v1',JSON.stringify([{id:'members',label:'Test GitLab',provider:'gitlab',origin:'https://git.example',enabled:true}]));
    const w=window as unknown as {__TAURI_INTERNALS__:{invoke:(command:string,args:any)=>Promise<unknown>}};
    const invoke=w.__TAURI_INTERNALS__.invoke;
    w.__TAURI_INTERNALS__.invoke=async(command,args)=>{
      if(command==='invite_member'){
        if(args.project!=='team/members-project'||args.recipient!=='new@example.org'||args.role!=='20')throw Error('Invitation scope mismatch');
        return 'GitLab accepted the invitation request.';
      }
      if(command!=='project_members')return invoke(command,args);
      if(args.selection.origin!=='https://git.example')throw Error('Unexpected host');
      const member={id:1,name:args.direct?'Direct member':'Group member',username:'example',access_level:30,expires_at:'2027-01-01'};
      return {project:'team/members-project',members:args.query?[]:[member],hasNext:args.page===1};
    };
  });
  await page.goto('/');
  await page.getByLabel('Add an existing repository').fill(repo);
  await page.getByRole('button',{name:'Open',exact:true}).click();
  await page.locator('.repo-picker').click();
  await page.getByRole('button',{name:'Project members · members-project'}).click();
  const dialog=page.getByRole('dialog',{name:'Project members'});
  await expect(dialog.getByText('Group member',{exact:true})).toBeVisible();
  await dialog.getByRole('button',{name:'Next'}).click();
  await expect(dialog.getByText('Page 2')).toBeVisible();
  await dialog.getByLabel('Membership type').selectOption('direct');
  await expect(dialog.getByText('Direct member',{exact:true})).toBeVisible();
  await expect(dialog.getByText('2027-01-01')).toBeVisible();
  await dialog.getByRole('button',{name:'Invite member'}).click();
  await dialog.getByLabel('GitLab email').fill('new@example.org');
  await dialog.getByLabel('Role',{exact:true}).selectOption('20');
  await dialog.getByRole('button',{name:'Review invitation'}).click();
  await expect(dialog.getByText('Confirm access for new@example.org as Reporter.')).toBeVisible();
  await dialog.getByRole('button',{name:'Send invitation'}).click();
  await expect(dialog.getByText('GitLab accepted the invitation request.')).toBeVisible();
  await dialog.getByLabel('Search members').fill('absent');
  await expect(dialog.getByText('No members found.')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});

test('copy repository link uses the clicked workspace entry', async ({page,context}) => {
  await context.grantPermissions(['clipboard-read','clipboard-write']);
  const fixture=pickerFixture('repository-links',[],2);
  git(fixture.paths[0],['remote','add','origin','git@gitlab.com:team/sub/project.git']);
  await connectRealCore(page,fixture.state);
  await page.goto('/');
  await page.locator('.repo-picker').click();
  async function expectAlignedActions() {
    for (const row of await page.locator('.repo-option').all()) {
      const centers = await row.locator('button.icon-button').evaluateAll(buttons => buttons.map(button => {
        const bounds = button.getBoundingClientRect();
        return bounds.top + bounds.height / 2;
      }));
      expect(centers).toHaveLength(3);
      expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(1);
    }
  }
  await expectAlignedActions();
  await page.getByRole('button',{name:'Copy repository link for project-0'}).click();
  await expect(page.getByText('Link copied',{exact:true})).toBeVisible();
  expect(await page.evaluate(()=>navigator.clipboard.readText())).toBe('https://gitlab.com/team/sub/project');
  await expect(page.locator('.repo-picker')).toContainText('project-1');
  await page.getByRole('button',{name:'Copy repository link for project-1'}).click();
  await expect(page.getByText('Add a remote to copy the repository link.')).toBeVisible();
  await expectAlignedActions();
});

test('submodule management restores a staged deletion and initializes missing checkouts in bulk', async ({page})=>{
  test.setTimeout(180000);
  const source=join(folder,'bulk-submodule-source'),parent=join(folder,'bulk-submodule-parent'),repo=join(folder,'bulk-submodule-local');
  mkdirSync(source);mkdirSync(parent);
  git(source,['init','-b','main']);writeFileSync(join(source,'file.txt'),'child\n');git(source,['add','.']);git(source,['commit','-m','Child']);
  git(parent,['init','-b','main']);git(parent,['-c','protocol.file.allow=always','submodule','add',source,'first']);git(parent,['-c','protocol.file.allow=always','submodule','add',source,'second']);git(parent,['add','.']);git(parent,['commit','-m','Two submodules']);git(folder,['clone',parent,repo]);
  git(repo,['rm','--cached','first','second']);
  await connectRealCore(page,join(folder,'bulk-submodule-state.json'));await page.goto('/');
  await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();
  const panel=page.getByRole('region',{name:'Branch submodules',exact:true});
  await page.locator('.working-row').click();
  await page.getByRole('button',{name:'Discard changes…',exact:true}).click();
  const discard=page.getByRole('region',{name:'Review discard',exact:true});
  await expect(discard.getByLabel('Discard first',{exact:true})).toBeDisabled();
  await discard.getByRole('button',{name:'Restore registration…',exact:true}).first().click();
  const registration=page.getByRole('region',{name:'Review submodule registration',exact:true});
  await registration.getByRole('button',{name:'Review registration change',exact:true}).click();
  await registration.getByRole('button',{name:'Unstage registration',exact:true}).click();
  await expect(panel.getByRole('button',{name:'Restore registration…',exact:true})).toHaveCount(1);
  await panel.getByRole('button',{name:'Restore registration…',exact:true}).click();
  await panel.getByRole('button',{name:'Review registration change',exact:true}).click();
  await panel.getByRole('button',{name:'Unstage registration',exact:true}).click();
  await expect(panel.getByRole('button',{name:'Initialize all…',exact:true})).toBeEnabled();
  await panel.getByRole('button',{name:'Initialize all…',exact:true}).click();
  await expect(panel.getByRole('button',{name:'Apply reviewed submodules',exact:true})).toBeEnabled();
  await panel.getByRole('button',{name:'Apply reviewed submodules',exact:true}).click();
  await expect(panel.getByText('Completed',{exact:false})).toHaveCount(2,{timeout:90000});
  await panel.getByRole('button',{name:'Close',exact:true}).click();
  await expect(panel.locator('.branch-submodule-open').first()).toBeEnabled();
  await panel.locator('.branch-submodule-open').first().click();
  await expect(page.getByRole('button',{name:'Return to bulk-submodule-local',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Return to bulk-submodule-local',exact:true}).click();
  await expect(page.locator('.repo-picker')).toContainText('bulk-submodule-local');
  expect(git(repo,['status','--porcelain'])).toBe('');
});

test('retained submodule recovery works from Working changes and Initialize all while offline', async ({page})=>{
  test.setTimeout(180000);
  const source=join(folder,'recover-module-source'),repo=join(folder,'recover-module-parent');
  mkdirSync(source);mkdirSync(repo);
  git(source,['init','-b','main']);writeFileSync(join(source,'file.txt'),'child\n');git(source,['add','.']);git(source,['commit','-m','Child']);
  git(repo,['init','-b','main']);git(repo,['-c','protocol.file.allow=always','submodule','add',source,'first']);git(repo,['-c','protocol.file.allow=always','submodule','add',source,'second']);git(repo,['add','.']);git(repo,['commit','-m','Record submodules']);
  const recorded=git(join(repo,'first'),['rev-parse','HEAD']);
  const index=readFileSync(join(repo,'.git/index'));
  rmSync(join(repo,'first'),{recursive:true});rmSync(join(repo,'second'),{recursive:true});
  renameSync(source,join(folder,'recover-module-offline'));
  await connectRealCore(page,join(folder,'recover-module-state.json'));await page.goto('/');
  await page.getByLabel('Add an existing repository').fill(repo);await page.getByRole('button',{name:'Open',exact:true}).click();
  await page.locator('.working-row').click();
  const working=page.locator('.working-submodule');
  await working.getByRole('button',{name:'Initialize…',exact:true}).click();
  await expect(working.getByRole('button',{name:'Recover recorded version',exact:true})).toBeEnabled();
  await working.getByRole('button',{name:'Recover recorded version',exact:true}).click();
  const panel=page.getByRole('region',{name:'Branch submodules',exact:true});
  await expect(panel.getByRole('button',{name:'Initialize all…',exact:true})).toBeEnabled();
  await panel.getByRole('button',{name:'Initialize all…',exact:true}).click();
  await expect(panel.getByText('Recover submodule',{exact:false})).toBeVisible();
  await panel.getByRole('button',{name:'Apply reviewed submodules',exact:true}).click();
  await expect(panel.getByText('Completed',{exact:false})).toBeVisible({timeout:90000});
  expect(git(join(repo,'first'),['rev-parse','HEAD'])).toBe(recorded);
  expect(git(join(repo,'second'),['rev-parse','HEAD'])).toBe(recorded);
  expect(git(repo,['status','--porcelain'])).toBe('');
  expect(readFileSync(join(repo,'.git/index'))).toEqual(index);
});

test('bulk branch deletion reviews local and remote scope and preserves work', async ({ page }) => {
  test.setTimeout(180000);
  const {repo, bare, tip} = await managementFixture(page, 'bulk-delete');
  git(bare, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  git(repo, ['push', 'origin', 'feature/manage', 'spare']);
  for (const remote of [false, true]) {
    await page.getByRole('button', {name:'Switch branch', exact:true}).click();
    if (remote) await page.locator('.branch-scopes button').last().click();
    await page.getByRole('button', {name:'Delete branches…'}).click();
    const dialog = page.getByRole('dialog', {name:remote ? 'Delete remote branches' : 'Delete local branches'});
    if (!remote) await expect(dialog.getByLabel('main', {exact:true})).toBeDisabled();
    const names = ['feature/manage', 'spare'];
    for (const name of names) await dialog.getByLabel((remote ? 'origin/' : '') + name, {exact:true}).check();
    if (remote) await dialog.getByLabel('origin/main', {exact:true}).check();
    await dialog.getByText(remote ? 'Review selected (3)' : 'Review selected (2)').click();
    await expect(dialog.getByText('Delete 2 branches')).toBeEnabled({timeout:45000});
    const refs = await dialog.locator('.recovery-ref').allTextContents();
    expect(refs).toHaveLength(2);
    expect(git(bare, ['rev-parse', 'spare'])).toBe(tip);
    await dialog.getByText('Delete 2 branches').click();
    await expect(dialog.getByRole('progressbar')).toBeVisible();
    await expect(dialog.getByText(remote ? 'Deleted 2 of 3 selected' : 'Deleted 2 of 2 selected')).toBeVisible({timeout:60000});
    expect(git(bare, ['rev-parse', 'main'])).toBe(git(repo, ['rev-parse', 'main']));
    for (const ref of refs) expect(git(repo, ['rev-parse', ref])).toBe(tip);
    for (const name of names) expect(git(remote ? bare : repo, ['branch', '--list', name])).toBe('');
    await dialog.getByText('Close', {exact:true}).click();
  }
  expect(git(repo, ['branch','--show-current'])).toBe('main');
  expect(git(repo, ['diff','--','file.txt'])).toContain('uncommitted work stays');
});

test('large branch picker renders a window and filters all branch names', async ({page}) => {
  const {repo, tip} = await managementFixture(page, 'large-picker');
  const updates = Array.from({length: 400}, (_, i) =>
    ['heads', 'remotes/origin'].map(prefix => `create refs/${prefix}/topic-${i} ${tip}\n`).join('')).join('');
  execFileSync('git', ['-C', repo, 'update-ref', '--stdin'], {input: updates});
  await page.getByRole('button', {name:'Switch branch', exact:true}).click();
  const picker = page.locator('#branch-picker');
  const input = picker.getByLabel('Find branch');
  for (const remote of [false, true]) {
    if (remote) await picker.locator('.branch-scopes button').last().click();
    await expect(picker.locator('.virtual-change-list')).toBeVisible();
    expect(await picker.locator('.branch-window button').count()).toBeLessThan(30);
    await input.fill('topic-399');
    await expect(picker.locator('.branch-window button')).toHaveCount(1);
    await expect(picker.locator('.branch-window strong')).toHaveText('topic-399');
    await input.press('ArrowDown');
    const match=picker.locator('.branch-window button');
    await expect(match).toBeFocused();
    await match.press('Escape');
    await expect(input).toBeFocused();
    await expect(input).toHaveValue('');
  }
  await input.fill('topic-');
  await picker.getByRole('button',{name:'Delete branches…'}).click();
  const dialog=page.getByRole('dialog',{name:'Delete remote branches'});
  const filter=dialog.getByLabel('Find branch');
  await expect(filter).toHaveValue('topic-');
  await expect(dialog.locator('.delete-list input')).toHaveCount(50);
  await expect(dialog.locator('.delete-pages')).toContainText('Page 1 of 8');
  const first=dialog.locator('.delete-list input').first();
  await first.check();
  await dialog.getByRole('button',{name:'Next',exact:true}).click();
  await expect(dialog.locator('.delete-pages')).toContainText('Page 2 of 8');
  await expect(first).not.toBeChecked();
  await filter.fill('topic-399');
  await expect(dialog).toContainText('1 selected outside this search. Review includes them.');
  await filter.press('Escape');
  await expect(filter).toHaveValue('');
  await filter.fill('topic-');
  await expect(first).toBeChecked();
});

test('standalone .gitmodules in History offers download then reviewed pointer commit', async ({page}) => {
  test.setTimeout(120000);
  const repo=join(folder,'declared-parent'), source=join(folder,'declared-source');
  for (const path of [source, repo]) {
    mkdirSync(path);
    git(path,['init','-b','main']);
  }
  git(source,['commit','--allow-empty','-m','Library commit']);
  const tip=git(source,['rev-parse','HEAD']);
  const manifest='[submodule "library"]\n\tpath = packages/child\n\turl = ../declared-source\n';
  writeFileSync(join(repo,'.gitmodules'),manifest);
  git(repo,['add','.gitmodules']);
  git(repo,['commit','-m','Only a declaration']);
  await connectRealCore(page,join(folder,'declared-state.json'));
  await page.goto('/');
  await page.getByLabel('Add an existing repository').fill(repo);
  await page.getByRole('button',{name:'Open',exact:true}).click();
  const panel=page.getByRole('region',{name:'Branch submodules',exact:true});
  const review=panel.getByRole('region',{name:'Review submodule registration',exact:true});
  await expect(panel).toContainText('packages/child');
  await expect(panel.getByRole('button',{name:'Initialize all…'})).toBeDisabled();
  await panel.getByRole('button',{name:'Review download…',exact:true}).click();
  await expect(review).toContainText('declared-source');
  await expect(review.getByRole('textbox')).toHaveCount(0);
  expect(existsSync(join(repo,'packages'))).toBe(false);
  await review.getByRole('button',{name:'Download submodule',exact:true}).click();
  await panel.getByRole('button',{name:'Stage registration…',exact:true}).click();
  await expect(review).toContainText(tip.slice(0,8));
  expect(git(repo,['diff','--cached','--name-only'])).toBe('');
  await review.getByRole('button',{name:'Stage registration',exact:true}).click();
  await expect(panel.getByRole('button',{name:'Manage submodule packages/child',exact:true})).toBeVisible();
  expect(git(repo,['diff','--cached','--name-only'])).toBe('packages/child');
  expect(git(repo,['rev-parse',':packages/child'])).toBe(tip);
  expect(readFileSync(join(repo,'.gitmodules'),'utf8')).toBe(manifest);
  await page.locator('.working-row').click();
  const working=page.getByRole('complementary',{name:'Working changes',exact:true});
  await working.getByLabel('Summary',{exact:true}).fill('Record the library');
  await working.getByRole('button',{name:'Review commit',exact:true}).click();
  await working.getByRole('button',{name:'Commit staged changes',exact:true}).click();
  await expect.poll(()=>git(repo,['log','-1','--format=%s'])).toBe('Record the library');
  expect(git(repo,['status','--porcelain'])).toBe('');
  expect(git(repo,['rev-parse','HEAD:packages/child'])).toBe(tip);
});

test('untracked .gitmodules in Working changes continues without typing and allows unstage', async ({page}) => {
  test.setTimeout(120000);
  const repo=join(folder,'new-parent'), source=join(folder,'new-source');
  for (const path of [source, repo]) {
    mkdirSync(path);
    git(path,['init','-b','main']);
  }
  git(source,['commit','--allow-empty','-m','Initial library']);
  writeFileSync(join(repo,'.gitmodules'),'[submodule "lib"]\n\tpath = lib\n\turl = ../new-source\n');
  await connectRealCore(page,join(folder,'new-state.json'));
  await page.goto('/');
  await page.getByLabel('Add an existing repository').fill(repo);
  await page.getByRole('button',{name:'Open',exact:true}).click();
  await page.locator('.working-row').click();
  const working=page.getByRole('complementary',{name:'Working changes',exact:true});
  await working.getByRole('button',{name:'Review download…',exact:true}).click();
  await working.getByRole('button',{name:'Download submodule',exact:true}).click();
  await working.getByRole('button',{name:'Stage registration…',exact:true}).click();
  await working.getByRole('button',{name:'Stage registration',exact:true}).click();
  const panel=page.getByRole('region',{name:'Branch submodules',exact:true});
  await panel.getByRole('button',{name:'Manage submodule lib', exact:true}).click();
  expect(git(repo,['ls-files'])).toBe('.gitmodules\nlib');
  await panel.getByRole('button',{name:'Unstage registration…',exact:true}).click();
  await panel.getByRole('button',{name:'Unstage registration',exact:true}).click();
  await expect(panel.getByRole('button',{name:'Stage registration…',exact:true})).toBeVisible();
  expect(git(repo,['ls-files'])).toBe('');
  expect(git(join(repo,'lib'),['rev-parse','HEAD'])).toBe(git(source,['rev-parse','HEAD']));
});

test('desktop shortcuts and folder drops keep a compact graph usable', async ({page},testInfo)=>{
  await connectRealCore(page,join(folder,'ux-shell.json'));
  await page.setViewportSize({width:780,height:560});
  await page.goto('/');
  await expect(page.locator('.add-form')).toContainText('Drop one repository');
  const path=page.locator('#repo-path');
  const drop=(paths:string[])=>path.evaluate((node,paths)=>{
    const rect=node.getBoundingClientRect();
    const position={x:(rect.x+12)*devicePixelRatio,y:(rect.y+8)*devicePixelRatio};
    (window as unknown as {gitnovaDrop:(value:unknown)=>void}).gitnovaDrop({paths,position});
  },paths);
  await drop([repository,repository]);
  await expect(path).toHaveValue('');
  await drop([repository]);
  await expect(path).toHaveValue(repository);
  await expect(path).toBeFocused();
  await page.keyboard.press('F1');
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await page.screenshot({path:testInfo.outputPath('compact-open.png')});
  await page.getByRole('button',{name:'Open',exact:true}).click();
  await expect(page.getByRole('button',{name:/Merge session cache fix/})).toBeVisible();
  const picker=page.locator('.repo-picker');
  const checkWidth=async()=>{
    for(const section of ['.topbar','.contextbar','.dock-toolbar']){
      await expect.poll(()=>page.locator(section).evaluate(node=>node.scrollWidth-node.clientWidth)).toBeLessThanOrEqual(1);
    }
  };
  await expect(page.locator('.dock-files button').first()).toBeVisible();
  await page.screenshot({path:testInfo.outputPath('compact-history.png')});
  await checkWidth();
  await picker.focus();
  await page.keyboard.press('Control+Shift+g');
  await expect(page.locator('.working-detail')).toBeVisible();
  await picker.focus();
  await page.keyboard.press('Control+2');
  await expect(page.locator('.releases-page')).toBeVisible();
  await picker.focus();
  await page.keyboard.press('Control+1');
  await expect(page.locator('.working-detail')).toBeVisible();
  await picker.focus();
  await page.keyboard.press('F1');
  const search=page.locator('.settings-faq input');
  await expect(search).toBeFocused();
  await search.fill('ssh');
  await search.press('Escape');
  await expect(search).toHaveValue('');
  await search.press('Escape');
  await expect(picker).toBeFocused();
  await page.evaluate(async()=>{
    const {setLocale}=await import('/src/i18n.ts');
    await setLocale('th');
    (await import('/src/theme.ts')).setTheme('light');
  });
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang','th');
  await expect(picker).toBeVisible();
  await expect(page.locator('.commit-row').first()).toBeVisible();
  await expect(page.locator('.dock-files button').first()).toBeVisible();
  await page.screenshot({path:testInfo.outputPath('compact-thai.png')});
  await checkWidth();
});

test('the welcome form waits for the catalog and keeps long diagnostics readable',async({page})=>{
  let release!:()=>void;
  const reading=new Promise<void>(resolve=>{release=resolve;});
  await connectRealCore(page,join(folder,'ux-startup.json'),command=>command==='catalog'?reading:undefined);
  await page.goto('/');
  try {
    await expect(page.getByText('Loading repositories…',{exact:true})).toBeVisible();
    await page.keyboard.press('Control+o');
    await expect(page.locator('#repo-path')).toHaveCount(0);
  } finally {release();}
  await expect(page.locator('#repo-path')).toBeVisible();
  await page.evaluate(async()=>{
    const {api}=await import('/src/api.ts');
    api.add=async()=>{throw new Error('From origin\n'+'updated branch\n'.repeat(30)+'error: cannot lock ref\nReview local history');};
  });
  await page.locator('#repo-path').fill(repository);
  await page.getByRole('button',{name:'Open',exact:true}).click();
  await expect(page.getByRole('alert')).toHaveText('error: cannot lock ref');
  const details=page.locator('.error-banner pre');
  await expect(details).toBeHidden();
  await page.getByRole('button',{name:'Show details'}).click();
  await expect(details).toBeVisible();
  await expect(details).toContainText('Review local history');
  await page.getByRole('button',{name:'Dismiss error'}).click();
  await expect(page.locator('#repo-path')).toHaveValue(repository);
});
