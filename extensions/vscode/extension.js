'use strict';
const vscode=require('vscode');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {execFile}=require('node:child_process');
const {randomBytes}=require('node:crypto');
const model=require('./model');
function cliDataFolder(){
 if(process.env.AGENT_CONTROL_DATA_DIR)return path.resolve(process.env.AGENT_CONTROL_DATA_DIR);
 if(process.platform==='win32')return path.join(process.env.APPDATA||path.join(os.homedir(),'AppData','Roaming'),'agent_ctrl-cli');
 if(process.platform==='darwin')return path.join(os.homedir(),'Library','Application Support','agent_ctrl-cli');
 return path.join(process.env.XDG_DATA_HOME||path.join(os.homedir(),'.local','share'),'agent_ctrl-cli')
}
function nodePath(cfg){
 const chosen=cfg.get('nodePath','');
 if(chosen){if(!path.isAbsolute(chosen))throw Error('Use an absolute path for agentControl.nodePath.');return chosen}
 const candidates=process.platform==='win32'?[path.join(process.env.ProgramFiles||'C:\\Program Files','nodejs','node.exe')]:['/opt/homebrew/bin/node','/usr/local/bin/node','/usr/bin/node'];
 const file=candidates.find(x=>fs.existsSync(x));
 if(!file)throw Error('Choose your Node.js 22.13+ executable in Agent Control settings.');
 return file
}
function activate(context){
 const keep=(...s)=>context.subscriptions.push(...s);
 const logo=fs.readFileSync(context.asAbsolutePath('media/agent-control.svg'),'utf8').replaceAll('#FFFFFF','currentColor');
 const cli=context.asAbsolutePath('runtime/agent-ctrl.mjs');
 const getConfig=()=>vscode.workspace.getConfiguration('agentControl');
 const out=vscode.window.createOutputChannel('Agent Control CLI');
 const change=new vscode.EventEmitter();
 let data,selected,board,busy,revision=0;
 const getData=()=>context.globalState.get('localDataDir')||cliDataFolder();
 async function invoke(args,json=true){
   if(!vscode.workspace.isTrusted)throw Error('Open a trusted VS Code window to use Agent Control.');
   const config=getConfig(),local=config.get('connection','local')==='local', dir=getData();
   if(local&&!fs.existsSync(path.join(dir,'control-plane.sqlite')))throw Error('Choose a CLI data folder containing control-plane.sqlite.');
   const argv=[cli,...args,...(json?['--json']:[]),...(local?['--serve','--data-dir',dir]:[])];
   const env={...process.env,AGENT_CONTROL_PROVIDER_PROBES:'0',AGENT_CONTROL_LIVE_AGENTS:'0'};
   delete env.NODE_OPTIONS;delete env.NODE_PATH;
   if(local){delete env.AGENT_CONTROL_SESSION_TOKEN;delete env.AGENT_CONTROL_URL}
   const raw=await new Promise((resolve,reject)=>execFile(nodePath(config),argv,{cwd:context.extensionPath,env,shell:false,windowsHide:true,timeout:30000,maxBuffer:8*1024*1024},(err,stdout,stderr)=>{
     if(err){let reason=String(stderr||'').trim();try{const info=JSON.parse(reason);reason=[info.error,info.recoveryAction].filter(Boolean).join(' ')}catch{}
       return reject(Error(reason.slice(0,400)||'Could not run Agent Control. Verify Node.js 22.13 or later.'))}
     resolve(stdout)
   }));
   return json?JSON.parse(raw):raw
 }
 const tree=vscode.window.createTreeView('agentControl.tasks',{treeDataProvider:{
   onDidChangeTreeData:change.event,getTreeItem:item=>item,
   getChildren:()=>data?data.items.map(t=>{const item=new vscode.TreeItem(t.title);item.description=t.lead;item.tooltip=[t.title,t.lead,model.label(t.status)].filter(Boolean).join(' · ');item.id=t.id;
    const [icon,color]=t.status==='completed'?['pass','testing.iconPassed']:t.status==='awaiting_approval'?['bell-dot','editorWarning.foreground']:['circle-outline','foreground'];
    item.iconPath=new vscode.ThemeIcon(icon,new vscode.ThemeColor(color));item.command={command:'agentControl.task',title:'Inspect Task',arguments:[t.id]};return item}):[]
 }});
 keep(tree,change,out);
 function draw(){
   if(!data)return;
   tree.description=data.status.activeProject?.name;
   tree.message=model.mode(data.status)+'  ·  '+data.items.filter(i=>i.status==='awaiting_approval').length+' awaiting approval';
   change.fire();
   if(board)board.webview.html=model.board(data,selected,randomBytes(18).toString('hex'),logo)
 }
 function enqueue(action){
   if(busy)return busy.then(()=>enqueue(action));
   busy=Promise.resolve().then(action).catch(err=>{tree.message=err.message;vscode.window.showErrorMessage('Agent Control — '+err.message)}).finally(()=>{busy=undefined});
   return busy
 }
 function refresh(){return enqueue(async()=>{
   const current=revision;
   if(getConfig().get('connection','local')==='local'&&!fs.existsSync(path.join(getData(),'control-plane.sqlite'))){
     tree.message='Open your Agent Control CLI data folder using the folder icon above.';return
   }
   tree.message='Loading Agent Control…';
   const loaded=await model.load(invoke);
   if(current!==revision)return;
   data=loaded;if(!data.items.some(t=>t.id===selected))selected=data.items[0]?.id;draw()
 })}
 async function show(id){
   if(!data)await refresh();
   if(!data){await vscode.commands.executeCommand('agentControl.tasks.focus');return}
   const task=data.items.find(t=>t.id===id);
   if(task){selected=task.id;if(!task.steps.length)await enqueue(async()=>Object.assign(task,model.describe(await invoke(['task','show',model.key(task.id)]))))}
   if(!board){
     board=vscode.window.createWebviewPanel('agentControl.overview','Agent Control',vscode.ViewColumn.Active,{enableScripts:true,localResourceRoots:[]});
     board.iconPath=vscode.Uri.file(context.asAbsolutePath('media/agent-control.svg'));
     board.onDidDispose(()=>{board=undefined});
     board.webview.onDidReceiveMessage(m=>{
       if(m?.action==='select'&&data?.items.some(t=>t.id===m.id))return show(m.id);
       if(m?.action==='sync')return refresh();
       if(m?.action==='output')return output()
     })
   }
   board.reveal();draw()
 }
 function output(){return enqueue(async()=>{const text=await invoke(['tasks','list'],false);out.clear();out.append(text);out.show(false)})}
 function clear(){revision++;data=undefined;selected=undefined;tree.description=undefined;change.fire();if(board)board.dispose()}
 async function selectData(){
   const chosen=await vscode.window.showOpenDialog({title:'Open an Agent Control CLI data folder',openLabel:'Use CLI data',canSelectFolders:true,canSelectFiles:false,canSelectMany:false});
   if(!chosen)return;
   if(chosen[0].scheme!=='file'||!fs.existsSync(path.join(chosen[0].fsPath,'control-plane.sqlite')))return vscode.window.showWarningMessage('Select the local CLI data folder containing control-plane.sqlite.');
   if(getConfig().get('connection','local')!=='local')return vscode.window.showWarningMessage('Set Agent Control connection to local first.');
   clear();await context.globalState.update('localDataDir',chosen[0].fsPath);await refresh();if(data)await show()
 }
 const commands={open:()=>show(),task:show,refresh,output,selectData,useDefault:async()=>{clear();await context.globalState.update('localDataDir',undefined);await refresh()}};
 for(const [name,fn] of Object.entries(commands))keep(vscode.commands.registerCommand('agentControl.'+name,fn));
 keep(vscode.workspace.onDidChangeConfiguration(e=>{if(e.affectsConfiguration('agentControl')){clear();refresh()}}));
 keep(tree.onDidChangeVisibility(e=>{if(e.visible&&!data&&!busy)refresh()}));
 if(tree.visible)refresh()
}
module.exports={activate};
