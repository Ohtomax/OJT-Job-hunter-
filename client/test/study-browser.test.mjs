import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { browserOptions, startBrowserFixture } from "./browser-fixture.mjs";

test("study generates a lesson, renders examples as text, grades, practices and reopens while disconnected", browserOptions, async t => {
  const id = randomUUID(), date = new Date().toISOString();
  let settings, connected = true, latest = null;
  const history = [], attempts = [];
  const questions = Array.from({length:5},(_,i)=>({concept:"Concept "+i,prompt:"Question "+i,
    choices: i ? ["A","B","C","D"] : ["True","False"]}));
  const {page} = await startBrowserFixture(t,({path,request,reply})=>{
    if (path === "/chatgpt/connection") return reply({connected,enabled:true});
    if (path === "/study" && request.method() === "POST") {
      settings = request.postDataJSON();
      return reply({id},201);
    }
    if (path === "/study") return reply({items:settings ? [{id,settings,date,attempts:history.length,fullScore:latest?80:null}] : [],more:false});
    if (path === "/study/"+id) return reply({id,settings,questions,history,latest,
      sections:[{heading:"Use components",text:"Build a user interface",example:"<script>throw 1</script>"}]});
    if (path === "/study/"+id+"/attempts") {
      const command=request.postDataJSON();
      attempts.push(command);
      const practice=!!command.practiceFrom;
      latest={id:command.id,date,practice,correct:practice?1:4,total:command.answers.length,missed:practice?[]:[0],
        review:command.answers.map((selected,index)=>({index,selected,answer:0,explanation:"Explanation "+index}))};
      history.unshift(latest);
      return reply(latest);
    }
    return reply({},404);
  },undefined,{local:true});
  const button = name=>page.getByRole("button",{name,exact:true});
  await page.goto("/study");
  await page.getByLabel("Topic",{exact:true}).fill("React");
  await page.getByLabel("Quiz questions").selectOption("5");
  await page.getByLabel("Language").selectOption("Filipino");
  await button("Generate study materials").click();
  await page.getByText("Use components",{exact:true}).waitFor();
  assert.deepEqual(settings,{topic:"React",difficulty:"Intermediate",language:"Filipino",count:5,
    notes:true,examples:true,explanations:true,consent:true});
  assert.equal(await page.locator("main script").count(),0);
  await page.getByText("<script>throw 1</script>",{exact:true}).waitFor();
  await button("Start quiz").click();
  assert.equal(await button("Check answers").isDisabled(),true);
  await page.getByLabel("False",{exact:true}).check();
  for (const choice of await page.getByLabel("A",{exact:true}).all()) await choice.check();
  await button("Check answers").click();
  await page.getByText("Explanation 0",{exact:true}).waitFor();
  assert.deepEqual(attempts[0].answers,[1,0,0,0,0]);
  await button("Practice missed questions").click();
  assert.equal(await page.getByRole("radio").count(),2);
  await page.getByLabel("True",{exact:true}).check();
  await button("Check answers").click();
  await page.getByText("All answers correct.",{exact:true}).waitFor();
  assert.equal(attempts[1].practiceFrom,attempts[0].id);
  connected=false;
  await page.setViewportSize({width:375,height:800});
  await page.goto("/study");
  await button("Connect ChatGPT").waitFor();
  await page.getByText("80% · Review",{exact:true}).waitFor();
  await page.getByRole("link",{name:/React/}).click();
  await button("Retake full quiz").waitFor();
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await button("Retake full quiz").click();
  assert.equal(await page.getByRole("radio").count(),18);
  assert.equal(await page.locator(":checked").count(),0);
});

test("study validates options and preserves the request after generation fails",browserOptions,async t=>{
  let sent;
  const {page}=await startBrowserFixture(t,({path,request,reply})=>{
    if (path==="/chatgpt/connection") return reply({enabled:true,connected:true});
    if (path==="/study" && request.method()==="POST") {
      sent=request.postDataJSON();
      return reply({error:{code:"chatgpt_usage_limit",message:"Please try later."}},429);
    }
    return reply({items:[],more:false});
  },undefined,{local:true});
  await page.goto("/study");
  const generate=page.getByRole("button",{name:"Generate study materials"});
  await page.getByLabel("Topic",{exact:true}).fill("History");
  await page.getByLabel("Interactive quiz").uncheck();
  await page.getByLabel("Study notes").uncheck();
  assert.ok(await generate.isDisabled());
  await page.getByLabel("Study notes").check();
  await generate.click();
  await page.getByText("Please try later.").waitFor();
  assert.equal(sent.count,0);
  assert.equal(sent.explanations,false);
  assert.equal(await page.getByLabel("Topic",{exact:true}).inputValue(),"History");
});

test("quiz-only lesson uses its own controls and skips the notes panel",browserOptions,async t=>{
  let settings;
  const id=randomUUID();
  const {page}=await startBrowserFixture(t,({path,request,reply})=>{
    if(path==="/chatgpt/connection") return reply({enabled:true,connected:true});
    if(path==="/study" && request.method()==="POST") {
      settings=request.postDataJSON();
      return reply({id},201);
    }
    if(path==="/study/"+id) return reply({id,settings,sections:[],latest:null,history:[],
      questions:Array.from({length:10},(_,i)=>({concept:"Topic",prompt:"Question "+i,choices:["True","False"]}))});
    return reply({items:[],more:false});
  },undefined,{local:true});
  await page.goto("/study");
  await page.getByText("ChatGPT connected",{exact:true}).waitFor();
  await page.getByLabel("Topic",{exact:true}).fill("Logic");
  await page.getByLabel("Study notes").uncheck();
  await page.getByLabel("Answer explanations").uncheck();
  await page.getByRole("button",{name:"Generate study materials"}).click();
  await page.getByRole("heading",{name:"Quiz ready"}).waitFor();
  assert.equal(settings.examples,false);
  assert.equal(settings.count,10);
  assert.equal(settings.explanations,false);
  assert.equal(await page.getByRole("heading",{name:"Study notes"}).count(),0);
});
