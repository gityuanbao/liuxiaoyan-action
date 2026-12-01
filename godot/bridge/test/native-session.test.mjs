import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,rmdirSync} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
import {Session} from '../session.mjs';
import {startSavedPlan} from '../plan-start.mjs';

const plan={id:'cet4',batch:5,goal:5,answerMode:'choose_word',difficulty:'all'};
const serverPath=fileURLToPath(new URL('../server.mjs',import.meta.url));
const readSave=path=>JSON.parse(readFileSync(path,'utf8'));

function testSave(t){
  const tempRoot=realpathSync(tmpdir());
  const directory=mkdtempSync(join(tempRoot,'lxya-native-test-'));
  const children=[];
  t.after(async()=>{
    for(const child of children){
      if(child.exitCode===null&&child.signalCode===null){
        const closed=once(child,'exit');
        child.kill();
        await closed;
      }
    }
    assert.equal(dirname(realpathSync(directory)),tempRoot);
    rmSync(directory,{recursive:true});
  });
  return {path:join(directory,'learning.json'),children};
}

async function bridge({path,children}){
  const probe=createServer().listen(0,'127.0.0.1');
  await once(probe,'listening');
  const port=probe.address().port;
  const closed=once(probe,'close');
  probe.close();
  await closed;

  const token=randomUUID();
  const child=spawn(process.execPath,[serverPath,String(port),token,path,String(process.pid)],{
    windowsHide:true,stdio:['ignore','ignore','pipe'],
  });
  children.push(child);
  let stderr='';
  child.stderr.setEncoding('utf8').on('data',chunk=>{stderr+=chunk;});
  const command=async(action='state',payload={},phone_layout=false)=>{
    const reply=await fetch('http://127.0.0.1:'+port,{
      method:'POST',headers:{Authorization:'Bearer '+token},
      body:JSON.stringify({action,payload,phone_layout}),signal:AbortSignal.timeout(1000),
    });
    return reply.json();
  };
  for(let attempt=0;attempt<50;attempt++){
    if(child.exitCode!==null)throw Error('Bridge exited: '+stderr);
    try{
      await command();
      return {child,command};
    }catch(error){
      if(attempt===49)throw error;
      await delay(50);
    }
  }
}

function correctOption(snapshot){
  const {token,options}=snapshot.choice;
  const option=options.find(row=>row.label===snapshot.word.word);
  assert.ok(option,'Expected the spelling of the current word among the choices');
  return {token,option:option.id};
}

async function finishChoices(command,snapshot){
  for(let count=0;count<40&&!snapshot.state.outcome;count++){
    snapshot=snapshot.choice.answered
      ? await command('tick',{delta:500},true)
      : await command('choose',correctOption(snapshot),true);
    assert.equal(snapshot.ok,true,snapshot.error);
  }
  assert.equal(snapshot.state.outcome,'victory');
}

test('only one Windows bridge can write a profile, and a stopped bridge releases it',{
  skip:process.platform!=='win32',timeout:15000,
},async t=>{
  const save=testSave(t);
  const first=await bridge(save);
  const started=await first.command('start_book',{id:'cet4'});
  const bookmarked=await first.command('bookmark',{id:started.word.id,saved:true});
  assert.equal(bookmarked.favorites.count,1);

  const second=await bridge(save);
  const blocked=await second.command('supply_enabled',{id:'armor',enabled:false});
  assert.equal(blocked.ok,false);
  assert.match(blocked.error,/另一个游戏窗口/);
  const exited=once(first.child,'exit');
  first.child.kill();
  await exited;

  const third=await bridge(save);
  const reopened=await third.command();
  assert.equal(reopened.favorites.count,1);
  assert.equal(reopened.progression.autoSupply.armor,true);
});

test('a failed answer write leaves the choice and legacy study progress ready to retry',t=>{
  const {path}=testSave(t);
  const legacy=new Session(path,{drawOnly:true});
  legacy.command('study_settings',{goal:30});
  const native=new Session(path,{drawOnly:true,atomicStudy:true});
  assert.equal(native.command('state').study.settings.goal,30);
  const question=startSavedPlan(native,plan);
  const payload=correctOption(question);
  const before=readSave(path);

  mkdirSync(path+'.tmp');
  try{
    assert.throws(()=>native.command('choose',payload),/EISDIR|EPERM|EACCES/);
    assert.deepEqual(readSave(path),before);
    const failed=native.snapshot();
    assert.equal(failed.choice.answered,false);
    assert.equal(failed.state.hits,0);
    assert.equal(failed.study.today.count,0);
    assert.equal(failed.lesson.completed,0);
  }finally{
    rmdirSync(path+'.tmp');
  }

  const answered=native.command('choose',payload);
  assert.equal(answered.choice.answered,true);
  assert.equal(answered.lesson.completed,1);
  assert.equal(answered.profile.xp,6);
  assert.equal(answered.study.today.count,1);
  const reopened=new Session(path,{drawOnly:true,atomicStudy:true}).command('state');
  assert.equal(reopened.profile.xp,6);
  assert.equal(reopened.study.today.count,1);
  assert.equal(Object.values(readSave(path).studyPlanner.days)[0].attempts,1);
});

test('restoring desktop layout restores spelling and adapted expeditions still settle',{
  timeout:15000,
},async t=>{
  const save=testSave(t);
  const original=new Session(save.path,{drawOnly:true});
  const stages=original.command('state').stages;
  const harbor=stages.findIndex(stage=>stage.id==='harbor-1');
  const date=new Date().toISOString();
  original.save({...original.profile,expedition:{
    clears:Object.fromEntries(stages.slice(0,harbor).map(stage=>[stage.id,{stars:3,date}])),
    runes:{},claims:[],
  }});

  const {command}=await bridge(save);
  await finishChoices(command,await command('mobile_plan_start',plan,true));
  const desktop=await command('start',{id:'harbor-1'});
  assert.equal(desktop.stage.lesson,'listening');
  assert.equal(desktop.choice,null);

  const compact=await command('state',{},true);
  assert.equal(compact.stage.lesson,'vocabulary');
  await finishChoices(command,compact);
  const saved=readSave(save.path);
  assert.ok(saved.expedition.clears['harbor-1']);
  assert.equal(saved.records[0].kind,'listening');
});
