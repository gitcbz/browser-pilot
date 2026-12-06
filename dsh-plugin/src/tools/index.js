// All pilot tools, in stable order.
import { createActTools } from './act.js'
import { createFineTools } from './fine.js'
import { createMetaTools } from './meta.js'
import { createReadTools } from './read.js'

import { createLifecycleTools } from './lifecycle.js'

export function createTools(deps)
{
    return [...createMetaTools(deps),...createReadTools(deps),...createActTools(deps),...createFineTools(deps),...createLifecycleTools(deps)]
}
