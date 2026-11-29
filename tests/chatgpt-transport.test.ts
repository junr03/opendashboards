import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import OpenAI from "openai";
import { chatGPTFetch, withInferenceTurn } from "@/lib/inference/chatgpt/transport";
import { writePrivate, ISSUER } from "@/lib/inference/chatgpt/session.mjs";
import { openAIBackend } from "@/lib/inference/openai";
import { createInferenceClient } from "@/lib/inference";
import { createInferencePerformance, measuredInferenceFetch, withInferencePhase } from "@/lib/inference/performance";

afterEach(() => vi.restoreAllMocks());
type Body = { model: string; input: Record<string, unknown>[]; [name: string]: unknown };
async function fixture(run: (client: OpenAI, calls: Body[], state: { mode: string; cancelled: boolean }) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(),"chatgpt-transport-test-"));
  await writePrivate(join(dir,"credentials.json"), { issuer:ISSUER,subject:"subject",client_id:"oaiapp_fixture",access_token:"private-oauth-access",refresh_token:"private-refresh",scopes:["chatgpt.tokens.use.direct"],expires_at:Date.now()+3_600_000 });
  const calls: Body[] = []; const state = { mode:"normal",cancelled:false };
  const server = createServer(async (req,res) => {
    expect(req.url).toBe("/v1/responses"); expect(req.headers.authorization).toBe("Bearer private-oauth-access");
    let raw="";for await(const chunk of req) raw+=chunk; const body:Body=JSON.parse(raw); calls.push(body);
    if(state.mode==="denied") {res.writeHead(403,{"x-request-id":"req_denied"}).end('{"detail":"policy restriction"}');return;}
    res.writeHead(200,{"Content-Type":"text/event-stream","x-request-id":"req_fixture"});
    if(state.mode==="pending") { req.socket.on("close",()=>{state.cancelled=true;});res.write(': waiting\n\n');return; }
    const send=(value:unknown)=>res.write(`event: response\r\ndata: ${JSON.stringify(value)}\r\n\r\n`);
    if(state.mode==="failed") {send({type:"response.failed",response:{error:{code:"subscription_sharing_usage_limit_exceeded",message:"private-error-output"}}});res.end();return;}
    if(state.mode==="incomplete") {send({type:"response.incomplete",response:{incomplete_details:{reason:"max_output_tokens"}}});res.end();return;}
    if(state.mode==="truncated") {send({type:"response.output_text.delta",delta:"partial"});res.end();return;}
    const output: Record<string,unknown>[] = [];
    if(body.model==="dashboard-fixture" || body.input.at(-1)?.type==="function_call_output") {
      const text=body.model==="dashboard-fixture" ? '{"program":"fixture","scripts":{}}' : "Saved the dashboard.";
      send({type:"response.output_text.delta",delta:text.slice(0,8)});send({type:"response.output_text.delta",delta:text.slice(8)});
      output.push({type:"message",role:"assistant",content:[{type:"output_text",text}]});
    } else {
      output.push({type:"reasoning",id:"rs_fixture",summary:[],encrypted_content:"private-encrypted-reasoning"});
      const item={type:"function_call",id:"fc_fixture",call_id:"call_fixture",name:"local_tool",arguments:'{"title":"fixture"}'};
      send({type:"response.output_item.added",output_index:1,item:{...item,arguments:""}});
      send({type:"response.function_call_arguments.delta",output_index:1,delta:'{"title":'});send({type:"response.function_call_arguments.delta",output_index:1,delta:'"fixture"}'});
      output.push(item);
    }
    send({type:"response.completed",response:{status:"completed",output,usage:{input_tokens:501,output_tokens:12,total_tokens:513,input_tokens_details:{cached_tokens:100}}}});res.end();
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");const address=server.address();if(!address||typeof address==="string")throw Error("Fixture address missing");
  const request:typeof fetch = (url, init)=> {expect(String(url)).toBe("https://api.openai.com/v1/responses");return fetch(`http://127.0.0.1:${address.port}/v1/responses`,init);};
  const client=new OpenAI({apiKey:"sdk-placeholder-never-forwarded",baseURL:"http://adapter.invalid/v1",maxRetries:0,fetch:measuredInferenceFetch(chatGPTFetch({directory:dir,request}))});
  try{await run(client,calls,state);}finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(dir,{recursive:true,force:true});}
}

describe("ChatGPT Responses transport",()=>{
  it("preserves tool context, streaming and history through the shared app interface",async()=>{
    await fixture(async(client)=>{
      const signal=new AbortController().signal;
      const execute=vi.fn(async(_input:unknown,context:{userId:string;signal:AbortSignal})=>context.userId);
      const runner=openAIBackend(client,false).runAgent({model:"chat-fixture",messages:[{role:"user",content:"Build"}],tools:[{name:"local_tool",description:"Save",parameters:{type:"object"},execute}],context:{userId:"owner",signal},signal,maxRounds:3});
      const chunks:unknown[]=[];runner.on("chunk",chunk=>chunks.push(chunk));await runner.done();
      expect(execute).toHaveBeenCalledWith({title:"fixture"},{userId:"owner",signal});
      expect(runner.messages.map(message=>message.role)).toEqual(["user","assistant","tool","assistant"]);
      expect(runner.messages.at(-1)).toMatchObject({content:"Saved the dashboard."});
      expect(runner.partialMessage).toBeUndefined();expect(chunks.length).toBeGreaterThan(0);
    });
  });

  it("runs the actual SDK tool loop, nested buffered generation, and encrypted reasoning replay",async()=>{
    const logs=vi.spyOn(console,"info").mockImplementation(()=>{});
    await fixture(async(client,calls)=>{
      const profile=createInferencePerformance(true);
      await profile.run(()=>withInferenceTurn(async()=>{
        const tool=vi.fn(async()=>{
          const dashboard=await withInferencePhase("dashboard",()=>client.chat.completions.create({model:"dashboard-fixture",messages:[{role:"system",content:"Return JSON"},{role:"user",content:"Generate"}],stream:false,max_tokens:16384,temperature:0}));
          expect(dashboard.choices[0].message.content).toBe('{"program":"fixture","scripts":{}}');return "saved";
        });
        const runner=client.chat.completions.runTools({model:"chat-fixture",messages:[{role:"system",content:"Private instructions"},{role:"user",content:"private-prompt"}],tools:[{type:"function",function:{name:"local_tool",description:"Save",parameters:{type:"object",properties:{title:{type:"string"}}},parse:JSON.parse,function:tool}}],stream:true});
        await expect(runner.finalContent()).resolves.toBe("Saved the dashboard.");expect(tool).toHaveBeenCalledTimes(1);
        expect(runner.messages.filter(m=>m.role==="tool")).toHaveLength(1);
      }));
      expect(calls).toHaveLength(3);
      for(const body of calls){expect(body).toMatchObject({store:false,stream:true,include:["reasoning.encrypted_content"]});for(const field of ["temperature","max_output_tokens","max_tokens","previous_response_id","stream_options"])expect(body).not.toHaveProperty(field);}
      expect(calls[0].input[0]).toMatchObject({type:"additional_tools",role:"developer"});
      expect(calls[0].input[1]).toMatchObject({role:"developer",content:"Private instructions"});
      expect(calls[2].input).toContainEqual({type:"reasoning",id:"rs_fixture",summary:[],encrypted_content:"private-encrypted-reasoning"});
      expect(calls[2].input.at(-1)).toMatchObject({type:"function_call_output",call_id:"call_fixture",output:"saved"});
      const report=profile.finish("completed")!;expect(report.calls.map(c=>c.phase)).toEqual(["chat","dashboard","chat"]);
      expect(report.calls[0]).toMatchObject({prompt_tokens:501,completion_tokens:12,cached_prompt_tokens:100,outcome:"completed"});expect(report.calls[1].ttft_ms).toBeNull();
    });
    for(const secret of ["private-prompt","private-oauth-access","private-refresh","Private instructions","private-encrypted-reasoning"])expect(JSON.stringify(logs.mock.calls)).not.toContain(secret);
  });
  it.each(["failed","incomplete","truncated"])("rejects %s streams and never publishes partial buffered output",async mode=>{
    vi.spyOn(console,"info").mockImplementation(()=>{});
    await fixture(async(client,_calls,state)=>{state.mode=mode;
      await expect(client.chat.completions.create({model:"dashboard-fixture",messages:[{role:"user",content:"Generate"}],stream:false})).rejects.toBeInstanceOf(OpenAI.APIError);
      await expect((async()=>{const stream=await client.chat.completions.create({model:"chat-fixture",messages:[{role:"user",content:"Generate"}],stream:true});for await(const _chunk of stream){/* read to terminal event */}})()).rejects.toBeInstanceOf(OpenAI.APIError);
    });
  });
  it("preserves admission status/request IDs and structured usage-limit codes",async()=>{
    vi.spyOn(console,"info").mockImplementation(()=>{});
    await fixture(async(client,_calls,state)=>{
      state.mode="denied";await expect(client.chat.completions.create({model:"fixture",messages:[],stream:false})).rejects.toMatchObject({status:403,requestID:"req_denied"});
      state.mode="failed";await expect(client.chat.completions.create({model:"fixture",messages:[],stream:false})).rejects.toMatchObject({code:"subscription_sharing_usage_limit_exceeded"});
    });
  });
  it("propagates cancellation to the upstream Responses request",async()=>{
    vi.spyOn(console,"info").mockImplementation(()=>{});
    await fixture(async(client,_calls,state)=>{
      state.mode="pending";const abort=new AbortController();const stream=await client.chat.completions.create({model:"fixture",messages:[],stream:true},{signal:abort.signal});
      const consume=(async()=>{for await(const _chunk of stream){/* wait */}})();setTimeout(()=>abort.abort(),20);await consume; expect(abort.signal.aborted).toBe(true);
      await vi.waitFor(()=>expect(state.cancelled).toBe(true));
    });
  });
  it("retains the existing Ollama-compatible implementation by default",()=>{
    const client=createInferenceClient({baseUrl:"http://ollama:11434/v1"});expect(client.baseURL).toBe("http://ollama:11434/v1");
  });
});
