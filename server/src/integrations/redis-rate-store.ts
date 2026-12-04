import { createHash, randomUUID } from "node:crypto";

interface RedisEvaluator {
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
}

export interface RateStore {
  retryAfter(scope: string, subject: string, limit: number, windowMs: number): Promise<number>;
}

const rollingWindow = `
local instant = redis.call('TIME')
local now = instant[1] * 1000 + math.floor(instant[2] / 1000)
local window = tonumber(ARGV[1])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - window)
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[2]) then
  local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  return math.max(1, math.ceil((tonumber(oldest[2]) + window - now) / 1000))
end
redis.call('ZADD', KEYS[1], now, ARGV[3])
redis.call('PEXPIRE', KEYS[1], window)
return 0
`;

export function createRedisRateStore(redis: RedisEvaluator): RateStore {
  return {
    async retryAfter(scope, subject, limit, windowMs) {
      const hash = createHash("sha256").update(subject).digest("hex");
      const retry = await redis.eval(rollingWindow, {
        keys: [`ojt:rate:${scope}:${hash}`],
        arguments: [String(windowMs), String(limit), randomUUID()],
      });
      if (typeof retry !== "number" || !Number.isSafeInteger(retry) || retry < 0) {
        throw new Error("Invalid response from rate store.");
      }
      return retry;
    },
  };
}
