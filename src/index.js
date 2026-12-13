/**
 * 入口。
 *
 *   /ws        → 交给聊天室；进同一间屋子，见同一群人
 *   其余路径   → public/ 下的静态页面
 */

export { Room } from './room.js';

import { Room } from './room.js';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/ws') {
      const room = env.ROOM.get(env.ROOM.idFromName('hall'));
      return room.fetch(request);
    }

    return env.ASSETS.fetch(request);
  }
};
