import { rawMessagesToLocal } from './messageTransform.js';
import { upsertProviderDisplay } from './providerActivity.mjs';

export function buildExecutorSubagentBlock(result, sessionId, agentType) {
  return {type:'tool',tool_name:'subagent_start',index:0,status:result.running?'running':'completed',
    arguments:JSON.stringify({agent_type:agentType,prompt:typeof result.prompt_preview==='string'?result.prompt_preview:'',session_id:sessionId}),
    result:{session_id:sessionId,agent_blocks:Array.isArray(result.agent_blocks)?result.agent_blocks:[],
      ...(typeof result.model==='string'?{model:result.model}:{}),
      ...(typeof result.empty_reason==='string'?{empty_reason:result.empty_reason}:{}),
      ...(typeof result.content_source==='string'?{content_source:result.content_source}:{})}};
}

/** Successful authorized view projection, not raw provider history. No decryption in renderer. */
export function adaptSubagentView({data,rawMessages,agentType,sessionId}) {
  if (!data || data.success===false || data.ok===false || data.status==='needs_authorization' || data.locked_reason) return null;
  if (['codex','claude','cursor','agy'].includes(agentType)) {
    return [{role:'assistant',content:'',blocks:[buildExecutorSubagentBlock(data,sessionId,agentType)]}];
  }
  if (agentType !== 'grok') return rawMessagesToLocal(rawMessages || []);
  const safeMessages = (rawMessages || []).map((message, messageIndex)=>{
    const meta = message.metadata || {};
    // The authenticated view can return decrypted display together with retained ciphertext.
    // A decryption failure never grants permission to use a stale plaintext projection.
    const displays = !meta.responses_display_decryption_error && Array.isArray(meta.responses_display) ? meta.responses_display : [];
    return {role:message.role,content:message.content,run_id:message.run_id,_msg_id:message._msg_id || `${message.run_id || sessionId || "view"}:${messageIndex}`,
      reasoning_content:typeof message.reasoning_content==='string'?message.reasoning_content:undefined,
      reasoning_seconds:message.reasoning_seconds,tool_calls:message.tool_calls,tool_call_id:message.tool_call_id,
      metadata:{timestamp:meta.timestamp,responses_display:displays}};
  });
  return rawMessagesToLocal(safeMessages).map(message=>{
    let blocks=[];
    for (const block of message.blocks || []) {
      if (block.type==='provider_activity') blocks=upsertProviderDisplay(blocks,block.activity,block.provider_namespace || message.run_id || message._msg_id || 'view');
      else blocks.push(block.type==='thinking'?{...block,display_label:'研究过程摘要',display_kind:'summary'}:block);
    }
    // Citation ranges refer to the returned answer; show them after it, in source order.
    return {...message,blocks:[...blocks.filter(b=>b.display_kind!=='citations'),...blocks.filter(b=>b.display_kind==='citations')]};
  });
}

export function reportedResearchUsage(data) {
  const u=data?.research_usage;
  if (!u || typeof u!=='object') return null;
  const count=n=>Number.isSafeInteger(n)&&n>=0?n:null;
  return {usage_scope:'最近一轮研究',prompt_tokens:count(u.input_tokens),completion_tokens:count(u.output_tokens),
    cost_status:u.cost_status,cost_in_usd_ticks:count(u.cost_in_usd_ticks),
    cost_usd:typeof u.cost_usd==='number'&&Number.isFinite(u.cost_usd)&&u.cost_usd>=0?u.cost_usd:null,
    x_search_calls:count(u.x_search_calls),x_posts_fetched:count(u.x_posts_fetched),x_users_fetched:count(u.x_users_fetched)};
}
