import {callTool} from '../src/buzz-mcp/tools';

export function sendToChannel(client, channel, text) {
  return callTool(client, {channel, topLevel:true}, 'send', {channel, text, audience:'everyone'});
}
