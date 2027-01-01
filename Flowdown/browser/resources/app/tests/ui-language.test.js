'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const events = require('node:events');

for (const edition of ['browser','image-browser']) {
 test(edition + ' follows the desktop language without changing input or site data', async () => {
    const folder = path.resolve(__dirname, '../../../..', edition, 'resources/app/src');
    const prefs = fs.mkdtempSync(path.join(os.tmpdir(), 'flowdown-ui-'));
    const file = path.join(prefs, 'settings.json');
    const language = require(path.join(folder, 'browser-language.js'));
    const app = new events.EventEmitter();
    const win = new events.EventEmitter();
    let listener, observe;
    const node = {nodeType:3, data:'Ayarlar', parentElement: {closest:()=>null}};
    const input = {
      nodeType:1, value:'Ayarlar', childNodes:[], matches:()=>false,
      hasAttribute: k=>k==='placeholder', placeholder:'Klasör adı',
      getAttribute(key){return this[key];}, setAttribute(key,value){this[key]=value;},
    };
    const root = {nodeType:1, matches:()=>false, hasAttribute:()=>false, childNodes:[node,input]};
    const env = {document:{documentElement:root},window:{akis:{onLanguage(cb){listener=cb;}}},
      MutationObserver:class {constructor(cb){observe=cb;} observe(){}}
    };
    const code = fs.readFileSync(path.join(folder,'ui-language.js'),'utf8');
    vm.runInNewContext(code,env);
    app.commandLine = {appendSwitch(){}};
    win.isDestroyed = ()=>false;
    win.webContents={send(channel,code,strings){
      assert.equal(channel,'flowdown:language');
      listener(code,strings);
    }};
    const save = (language) => {
      fs.writeFileSync(file+'.tmp',JSON.stringify({language}));
      fs.renameSync(file+'.tmp',file);
    };
    const before = process.env.FLOWDOWN_UI_STATE;
    try {
      process.env.FLOWDOWN_UI_STATE=prefs;
      save('en');
      language.start(app,prefs);
      language.connect(win);
      assert.equal(root.lang,'en');
      assert.equal(node.data,'Settings');
      assert.equal(input.placeholder,'Folder name');
      assert.equal(input.value,'Ayarlar');
      assert.equal(language.menu([{label:'Yeni sekme'}])[0].label,'New tab');
      node.data='İndir';
      observe([{type:'characterData',target:node}]);
      assert.equal(node.data,'Download');
      save('tr');
      for(let i=0;i<40 && root.lang!=='tr';i++) await new Promise(resolve=>setTimeout(resolve,75));
      assert.equal(root.lang,'tr');
      assert.equal(node.data,'İndir');
      assert.equal(input.placeholder,'Klasör adı');
      assert.equal(language.menu([{label:'Yeni sekme'}])[0].label,'Yeni sekme');
    } finally {
      app.emit('will-quit');
      win.emit('closed');
      if(before===undefined) delete process.env.FLOWDOWN_UI_STATE;
      else process.env.FLOWDOWN_UI_STATE=before;
      fs.rmSync(prefs,{recursive:true,force:true});
    }
 });
}
