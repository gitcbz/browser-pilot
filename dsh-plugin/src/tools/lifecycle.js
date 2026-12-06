import { defineTool, requireTab } from './common.js'

export function createLifecycleTools(deps)
{
    return [true,false].map(active=>defineTool({
        name:active?'start_pilot':'end_pilot',
        description:active?'Keep the DSH operation indicator visible on this tab until end_pilot, including after page reloads.':'Clear the persistent DSH operation indicator and restore normal overlay behavior. Does not cancel input already in progress.',
        parameters:{type:'object',properties:{tabId:{type:'integer',description:'Target tab; defaults to the active tab.'}},additionalProperties:false},
        async execute(args,exec)
        {
            const tabId=requireTab(deps,args)
            const result=await deps.request('overlay.lifecycle',{tabId,active},{signal:exec?.signal})
            return {text:`Tab ${tabId}: ${active?'persistent indicator enabled':'persistent indicator cleared'}`,result}
        }
    }))
}
