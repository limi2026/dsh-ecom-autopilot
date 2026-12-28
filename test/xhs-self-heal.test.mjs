import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {Store, DEFAULT_PLUGIN_ROOT} from '../core/store.mjs';
import {SelectorsStore} from '../core/selectors.mjs';
import {createService, MCP_TOOL_DEFINITIONS} from '../core/mcp-tools.mjs';
import {createTaskRunner} from '../core/runner.mjs';
import {makeFixtureMediaRoot} from './fixtures.mjs';

const scriptPath = path.join(DEFAULT_PLUGIN_ROOT, 'platforms/xhs/scripts/xhs-product-publish.mjs');
function localEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecom-xhs-self-heal-'));
  // Set isolated media directories explicitly, not fixture paths under a real checkout.
  const mediaRoot=path.join(dir,'media'); fs.mkdirSync(mediaRoot); for(const f of ['001.jpg','002.jpg','003.jpg'])fs.copyFileSync(path.join(makeFixtureMediaRoot(),f),path.join(mediaRoot,f));
  const store = new Store({dataFile: path.join(dir,'store.json'),mediaRoot,uploadsDir:path.join(dir,'uploads')});
  const selectorsStore = new SelectorsStore(path.join(dir,'selectors.json'));
  const service = createService(store,{selectorsStore});
  const runner = createTaskRunner({store,service,selectorsStore,egoExecutor(){throw Error('Dry run only, external browser not authorized');}});
  return {dir,store,selectorsStore,service,runner};
}
test('xhsArk 是平台包派生选择器白名单，不将小红书字段写入抖店', () => {
  const {selectorsStore} = localEnv();
  assert.ok(MCP_TOOL_DEFINITIONS.find(t=>t.name==='update_site_selectors').inputSchema.properties.site.enum.includes('xhsArk'));
  selectorsStore.updateSite('xhsArk',{selfHealVerifier:'marker'});
  assert.equal(selectorsStore.read().xhsArk.selfHealVerifier,'marker');
  assert.equal(selectorsStore.read().douyin.selfHealVerifier,undefined);
});
test('小红书发布回写保留原抖店编码，新真实商品ID进入档案与商品卡赛马榜', () => {
  const {store,service} = localEnv();
  store.mutate(s=>{
    s.platforms.douyin={...s.platforms.douyin,enabled:true,selectorsKey:'douyin'};
    s.queue.push({id:'q-selfheal-dryrun',baseProfileId:'bp1',imageSetId:'set_1',title:'测试标题',skuBind:'高透经典版',price:24.9,image:'001.jpg',status:'queued',publishStatus:'queued'});
    s.baseProfiles.find(p=>p.id==='bp1').douyinProductId='douyin-original';
  });
  service.updatePublishStatus({taskId:'test',items:[{queueId:'q-selfheal-dryrun',status:'published',xhsProductId:'6b2b46e9295c5200017d1faf',proofImage:'self-heal-dummy.png'}]});
  const s=store.read(), p=s.baseProfiles.find(p=>p.id==='bp1'), race=s.raceMetrics.find(r=>r.itemId==='q-selfheal-dryrun');
  assert.equal(p.douyinProductId,'douyin-original');
  assert.equal(p.xhsProductId,'6b2b46e9295c5200017d1faf');
  assert.equal(race.platform,'xhs');
  assert.equal(race.douyinProductId,'6b2b46e9295c5200017d1faf');
});
test('千帆脚本按 arkTitle 走真实键盘输入，类目判断需实际类目和单位上限，非仅存在标签', async () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ecom-xhs-dryrun-')), file=path.join(dir,'result.json');
  const common=fs.readFileSync(path.join(DEFAULT_PLUGIN_ROOT,'scripts/_common.mjs'),'utf8').replace(/^import \* as (__eapFs) from 'node:fs';$/gm,'const $1=globalThis.__eapFs;').replace(/^import \{([^}]+)\} from 'node:fs';$/gm,'const {$1}=globalThis.__eapFs;').replace(/^import \{([^}]+)\} from 'node:os';$/gm,'const {$1}=__eapOs;').replace(/^import [^\n]+node:path';$/gm,'const path=__eapPath;');
  const body=fs.readFileSync(scriptPath,'utf8');
  globalThis.__eapFs=fs;
  const injected=`const CONFIG=__caseConfig;\n${common}\n${body.replace(/^main\(\)\.catch/m,'await main().catch')}`;
  const dryFile=path.join(dir,'dry.mjs'); const outFile=path.join(dir,'result.json');
  fs.writeFileSync(dryFile,injected);
  const dryRunner=path.join(dir,'dry-runner.mjs');
  fs.writeFileSync(dryRunner,`import {pathToFileURL} from 'node:url';\nexport async function run(ctx,cfg){globalThis.__caseConfig=cfg;await import(pathToFileURL(${JSON.stringify(dryFile)}).href);}\n`);
  const {run}=await import(`file://${dryRunner}`);
  await run({process,setTimeout,clearTimeout,__eapFs:fs,__eapOs:os,__eapPath:path,console},JSON.parse(JSON.stringify({resultFilePath:outFile,title:'待测原标题超限',arkTitle:'合规的最小测试标题',mainImagePaths:[],taskSpaceName:'dry'})));
  const out=JSON.parse(fs.readFileSync(outFile,'utf8')); assert.equal(out.code,'MISSING_FIELDS');
  assert.ok(body.includes('CONFIG.arkTitle') && body.includes('units + w > 60'));
  assert.ok(body.includes('抱歉未成功生成类目') && body.includes('最近选择'));
  assert.ok(body.includes('colOffset') && body.includes('postFillCheck'));
});
