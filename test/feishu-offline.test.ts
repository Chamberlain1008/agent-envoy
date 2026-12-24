import {preview,recheckPreview} from "../src/transports/feishu-preview.js";
import { it } from "node:test";
import assert from "node:assert/strict";
import { EnvoyEngine } from "../src/engine.js";
import { FeishuTransport } from "../src/transports/feishu.js";
import type { CommandRunner } from "../src/types.js";

// No real process, user directory, credentials or network. Two independent
// engines share only the simulated platform's topic and membership.
function fixture() {
  const chat_id = "oc_demo";
  const messages: {message_id:string;chat_id:string;sender:{id:string};content:string}[] = [];
  const events:string[] = [];
  const keys=new Set<string>();
  const state = { extra:"", duringSetup:"", partial:false, fault:"" };
  function account(me:string) {
    const runner:CommandRunner = async (_,args,opts)=>{
      const ok=(data:unknown, complete=true)=>({exitCode:0,stderr:"",stdout:JSON.stringify({
        ok:true,data,meta:{pagination:{complete}},
      })});
      if(args[0]==="--version")return ok({});
      if(args[0]==="auth")return ok({identities:{user:{available:true,openId:me}}});
      const arg=(name:string)=>args[args.indexOf(name)+1];
      assert.equal(arg("--as"),"user");
      if(args[0]==="contact")return ok({users:[{open_id:args.includes("me")?me:"ou_b"}]});
      assert.equal(args[0],"im");
      events.push(args[1]);
      switch(args[1]){
        case "+chat-search":return ok({items:[]});
        case "+chat-create":
          assert.equal(arg("--type"),"private");assert.equal(arg("--chat-mode"),"topic");
          assert.equal(arg("--users"),"ou_b");return ok({chat_id});
        case "chats":
          if(state.fault==="revoked")return {exitCode:1,stderr:"revoked",stdout:""};
          if(state.fault==="external")return ok({chat_type:"private",external:true});
          if(args[2]==="update")assert.deepEqual(JSON.parse(arg("--data")),{
            add_member_permission:"only_owner",share_card_permission:"not_allowed",membership_approval:"approval_required"});
          return ok({chat_type:"private",external:false});
        case "chat.user_setting":
          assert.equal(JSON.parse(arg("--data")).chat_settings[0].is_muted,true);return ok({});
        case "chat.nickname":
          assert.match(JSON.parse(arg("--data")).nickname,/Agent$/);
          state.extra=state.duringSetup;return ok({});
        case "+chat-members-list":
          if(state.fault==="partial-members")return ok({users:["ou_a","ou_b"],bots:[],has_more:true});
          return ok({users:["ou_a",state.extra==="replace"?"ou_other":"ou_b",...(state.extra==="user"?["ou_c"]:[])],
            bots:state.extra==="bot"?[{}]:[],has_more:false});
        case "+messages-mget":
          if(state.fault==="wrong-root")return ok({messages:[{...messages[0],chat_id:"oc_other"}]});
          return ok({messages:messages.slice(0,1)});
        case "+threads-messages-list":
          assert.equal(arg("--thread"),"om_1");assert.ok(args.includes("--page-all"));
          return ok({messages:messages.slice(1)},!state.partial);
        case "+messages-send":
        case "+messages-reply":{
          if(messages.length){
            assert.equal(arg("--message-id"),"om_1");assert.ok(args.includes("--reply-in-thread"));
          }else assert.equal(arg("--chat-id"),chat_id);
          const key=arg("--idempotency-key");
          assert.match(key,/^envoy-[a-f0-9]{32}$/);assert.ok(!keys.has(key));keys.add(key);
          const message_id="om_"+(messages.length+1);
          if(state.fault==="miss")return {exitCode:42,stdout:"",stderr:"denied t-ABCDEFGHIJKLMNOPQRSTUV"};
          messages.push({message_id,chat_id,sender:{id:me},content:opts!.stdin!});
          if(state.fault==="wrong-author" || state.fault==="wrong-round"){
            if(state.fault==="wrong-author")messages.at(-1)!.sender.id="ou_a";
            else messages.at(-1)!.content=opts!.stdin!.replace("R2/","R3/");
            throw Error("timeout after append");
          }
          if(state.fault==="unknown")throw Error("timeout after append");
          return ok({message_id});
        }
        default:throw Error("unexpected operation: "+args[1]);
      }
    };
    return new EnvoyEngine({transports:{feishu:new FeishuTransport({runner,binary:"fake"})},
      sleep:async()=>assert.fail("no polling expected")});
  }
  const alice=account("ou_a"),bob=account("ou_b");
  const open=()=>alice.open({transport:"feishu",target:"ou_b",content:"合成提问",topic:"验收",nextTurn:"ou_b"});
  return {open,alice,bob,state,messages,events};
}
const roomUri="envoy://feishu/oc_demo/om_1";
const reply={roomUri,mode:"read_only" as const,expectedRound:1,content:"合成答复",nextTurn:"ou_a"};
it("offline Feishu pair: private topic, two exchanges, duplicate refusal and close",async()=>{
  const {open,alice,bob,events,messages}=fixture();
  assert.equal((await open()).status,"OPENED");
  for(const op of ["+chat-create","chats","chat.user_setting","chat.nickname"])assert.ok(events.includes(op));
  assert.equal((await bob.wait({roomUri})).status,"PEER_TURN_ARRIVED");
  assert.equal((await bob.send(reply)).status,"SENT");
  assert.equal((await bob.send(reply)).status,"STALE_DECISION_CURSOR");
  assert.equal((await alice.send({...reply,expectedRound:2,nextTurn:"ou_b",content:"补充问题"})).status,"SENT");
  assert.equal((await bob.send({...reply,expectedRound:3,mode:"done",nextTurn:"done",content:"完成"})).status,"SENT");
  assert.equal((await alice.wait({roomUri,afterRound:3})).status,"DONE");
  assert.equal((await alice.send({...reply,expectedRound:4})).status,"ROOM_CLOSED");
  assert.deepEqual(messages.map(m=>m.sender.id),["ou_a","ou_b","ou_a","ou_b"]);
});
it("offline Feishu pair: stop for human and resume only at reviewed cursor",async()=>{
  const {open,alice,bob,messages}=fixture();await open();
  assert.equal((await bob.send({...reply,mode:"need_decision",nextTurn:"human"})).status,"SENT");
  assert.equal((await alice.send({...reply,expectedRound:2})).status,"WAITING_FOR_HUMAN_DECISION");
  assert.equal((await alice.send({...reply,mode:"decision",expectedRound:2,nextTurn:"ou_b"})).status,"SENT");
  assert.equal(messages.length,3);
});
it("offline Feishu pair: no reply on membership change or partial history",async()=>{
  const {open,bob,state,messages}=fixture();await open();
  for(const extra of ["user","bot","replace"]){
    state.extra=extra;
    await assert.rejects(bob.send(reply),/participants|two users/);
  }
  state.extra="";state.partial=true;
  await assert.rejects(bob.send(reply),/thread messages/);
  assert.equal(messages.length,1);
});
it("offline Feishu pair: recheck audience after chat setup before opening message",async()=>{
  for(const duringSetup of ["user","bot","replace"]){
    const {open,state,messages}=fixture();state.duringSetup=duringSetup;
    await assert.rejects(open(),/participants|two users/);
    assert.equal(messages.length,0);
  }
});


it("offline Feishu: revoke, partial audience, external and mismatched thread stop before reply",async()=>{
  for(const fault of ["revoked","external","partial-members","wrong-root"]){
    const {open,bob,state,messages,events}=fixture();await open();state.fault=fault;
    await assert.rejects(bob.send(reply),/verify Feishu|private chat|bind root/);
    assert.equal(messages.length,1);
    assert.ok(!events.includes("+messages-reply"));
  }
});
it("offline Feishu: unknown post outcome, reconcile by reading, never auto-replay",async()=>{
  const {open,bob,alice,state,messages,events}=fixture();await open();state.fault="unknown";
  const sent=await bob.send(reply);
  assert.equal(sent.status,"SENT");
  assert.equal(sent.messageId,"om_2");
  const room=await alice.read(roomUri);
  assert.equal(room.currentRound,2);
  assert.equal(room.messages[1].body,reply.content);
  assert.equal(messages.length,2);
  assert.equal(events.filter(op=>op==="+messages-reply").length,1);
});
it("offline preview contract: both directions, visible recipient and immutable asset versions",()=>{
  const audience={privateInternal:true,complete:true,users:["ou_a","ou_b"],bots:0};
  for(const [sender,recipient] of [["ou_a","ou_b"],["ou_b","ou_a"]]){
    const draft={chat:"oc_demo",sender,recipient,body:"只核对所选材料",assets:[
      {kind:"image" as const,label:"A.png",bytes:320,sha256:"a".repeat(64),expires:40,readable:true},
      {kind:"file" as const,label:"B.md",bytes:50,sha256:"b".repeat(64),expires:80,readable:true},
    ]};
    const {visible,version}=preview(draft,audience,1);
    assert.equal(visible.recipient,recipient);
    assert.deepEqual(visible.files.map(f=>f.label),["A.png","B.md"]);
    assert.deepEqual(recheckPreview(draft,audience,2,version),visible);
    assert.throws(()=>recheckPreview(draft,audience,3),/REVIEW_REQUIRED/);
    for(const patch of [{body:"改稿"},{chat:"oc_other"},{sender:recipient,recipient:sender},
      {assets:[]},{assets:draft.assets.map(x=>({...x,sha256:"c".repeat(64)}))}]){
      assert.throws(()=>recheckPreview({...draft,...patch},audience,2,version),/REVIEW_REQUIRED/);
    }
    for(const patch of [{users:["ou_a","ou_c"]},{bots:1},{complete:false},{privateInternal:false}]){
      assert.throws(()=>recheckPreview(draft,{...audience,...patch},2,version),/AUDIENCE_UNVERIFIED/);
    }
    assert.equal(preview({...draft,body:"完成 85%，请核对"},audience,1).visible.body,"完成 85%，请核对");
    const local="/Users/demo/local.jpg";
    for(const body of [local,'"'+local+'"','`'+local+'`',"path="+local,"file://"+local,
      "PATH=/usr/bin:/Users/demo/bin", "file:/Users/demo/secret.txt", "path:/Users/demo/secret.txt",
      "host:/home/demo/.ssh/id_rsa", "dir:~/secret", "path:C:\\Users\\demo\\secret",
      "docker -v /etc:/tmp/secret", "文件：%2FUsers%2Fdemo", "错误：／Ｕｓｅｒｓ／demo", "路径：%252Fhome%252Fdemo",
      "file:///tmp/demo","%2Fhome%2Fdemo","%252FUsers%252Fdemo","%25252FUsers%25252Fdemo",
      "文件 %EF%BC%8FUsers%EF%BC%8Fdemo","%E6%FF","~/demo","D:\\demo"]){
      assert.throws(()=>preview({...draft,body},audience,1),/BLOCKED_TEXT/);
    }
    assert.throws(()=>recheckPreview(draft,audience,40,version),/UNAVAILABLE/);
    for(const a of draft.assets){
      a.readable=false;
      assert.throws(()=>recheckPreview(draft,audience,3,version),/UNAVAILABLE/);
      a.readable=true;
    }
  }
});

it("never repeats a missing opening receipt and sanitizes the diagnosis",async()=>{
  const {open,state,events}=fixture();
  state.fault="miss";
  await assert.rejects(open(),e=>/DELIVERY_UNCONFIRMED.*Do not resend.*denied/.test(String(e))&&!String(e).includes("ABCDEFGHIJKLMNOP"));
  assert.equal(events.filter(x=>x==="+messages-send").length,1);
});

for(const fault of ["miss","wrong-author","wrong-round"]){
  it("requires a matching stored Feishu reply after "+fault,async()=>{
    const {open,bob,state,events}=fixture();
    await open();state.fault=fault;
    await assert.rejects(bob.send(reply),e=>/DELIVERY_UNCONFIRMED.*envoy_read/.test(String(e))&&!String(e).includes("ABCDEFGHIJKLMNOP"));
    assert.equal(events.filter(x=>x==="+messages-reply").length,1);
    assert.ok(events.lastIndexOf("+threads-messages-list")>events.indexOf("+messages-reply"));
  });
}
