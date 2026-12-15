// Lua scripts for the comm Redis limiter (see store.ts for the model). Each script runs atomically
// in Redis, so concurrent senders (or a restarted sender racing an old one) cannot double-spend a
// token or miss a count. The caller passes the time (`nowMs`): with one sender container the clock
// is the same process clock the attempt rows use; see WP-6-REPORT open questions for multi-host.
//
// KEYS (all scripts that touch usage): [1] meta hash (field rebuilt), [2] usage hash
// (fields: oldest, total, m<minute>). acquire adds [3] auth bucket hash, [4] shared bucket hash
// (fields tokens, ts).

const PRUNE = `
local function prune(usage, nowMin, window)
  local cutoff = nowMin - window
  local oldest = tonumber(redis.call('HGET', usage, 'oldest'))
  local total = tonumber(redis.call('HGET', usage, 'total')) or 0
  if oldest == nil then
    redis.call('HSET', usage, 'oldest', cutoff + 1, 'total', total)
    return total, cutoff + 1
  end
  if cutoff - oldest > window then
    redis.call('DEL', usage)
    redis.call('HSET', usage, 'oldest', cutoff + 1, 'total', 0)
    return 0, cutoff + 1
  end
  while oldest <= cutoff do
    local field = 'm' .. oldest
    local v = tonumber(redis.call('HGET', usage, field))
    if v then
      total = total - v
      redis.call('HDEL', usage, field)
    end
    oldest = oldest + 1
  end
  if total < 0 then total = 0 end
  redis.call('HSET', usage, 'oldest', oldest, 'total', total)
  return total, oldest
end
local function count(usage, minute, oldest, nowMin, n)
  local m = minute
  if m > nowMin then m = nowMin end
  if m < oldest then m = oldest end
  redis.call('HINCRBY', usage, 'm' .. m, n)
  return tonumber(redis.call('HINCRBY', usage, 'total', n))
end
`;

/**
 * ARGV: nowMs, cls ('auth'|'shared'), n, authRate, sharedRate, authCap, sharedCap, daily,
 * nonAuthCap, window, holdMs. Returns {status, a, b}:
 *   GRANTED source total | WAIT waitMs total | QUOTA_EXHAUSTED total | NO_CAPACITY | REBUILD_REQUIRED
 */
export const ACQUIRE_LUA = `${PRUNE}
local now = tonumber(ARGV[1])
local cls = ARGV[2]
local n = tonumber(ARGV[3])
local authRate = tonumber(ARGV[4])
local sharedRate = tonumber(ARGV[5])
local authCap = tonumber(ARGV[6])
local sharedCap = tonumber(ARGV[7])
local daily = tonumber(ARGV[8])
local nonAuthCap = tonumber(ARGV[9])
local window = tonumber(ARGV[10])
local hold = tonumber(ARGV[11])
if redis.call('HGET', KEYS[1], 'rebuilt') ~= '1' then return {'REBUILD_REQUIRED'} end
if cls ~= 'auth' and sharedRate <= 0 then return {'NO_CAPACITY'} end
local nowMin = math.floor(now / 60000)
local total, oldest = prune(KEYS[2], nowMin, window)

local function refill(key, rate, cap)
  if rate <= 0 then return 0, now end
  local t = redis.call('HMGET', key, 'tokens', 'ts')
  local tokens = tonumber(t[1])
  local ts = tonumber(t[2])
  if tokens == nil or ts == nil then return cap, now end
  if now > ts then
    tokens = tokens + (now - ts) / 1000 * rate
    ts = now
  end
  if tokens > cap then tokens = cap end
  return tokens, ts
end
local function save(key, tokens, ts, rate)
  if rate <= 0 then return end
  redis.call('HSET', key, 'tokens', tostring(tokens), 'ts', tostring(ts))
end

local a, ats = refill(KEYS[3], authRate, authCap)
local s, sts = refill(KEYS[4], sharedRate, sharedCap)
local limit = nonAuthCap
if cls == 'auth' then limit = daily end
if total + n > limit then
  save(KEYS[3], a, ats, authRate)
  save(KEYS[4], s, sts, sharedRate)
  return {'QUOTA_EXHAUSTED', tostring(total)}
end
-- Auth priority: while an auth request waits, shared requests leave the shared bucket to auth.
if cls ~= 'auth' then
  local held = tonumber(redis.call('HGET', KEYS[3], 'hold')) or 0
  if held > now then
    save(KEYS[3], a, ats, authRate)
    save(KEYS[4], s, sts, sharedRate)
    return {'WAIT', tostring(math.max(1, math.min(100, math.ceil(held - now)))), tostring(total)}
  end
end
local source = nil
local needA = math.min(n, authCap)
local needS = math.min(n, sharedCap)
if cls == 'auth' and authRate > 0 and a >= needA then
  a = a - n
  source = 'auth'
elseif sharedRate > 0 and s >= needS then
  s = s - n
  source = 'shared'
end
save(KEYS[3], a, ats, authRate)
save(KEYS[4], s, sts, sharedRate)
if source == nil then
  local wait = math.huge
  if sharedRate > 0 then wait = (needS - s) / sharedRate end
  if cls == 'auth' and authRate > 0 then
    local wa = (needA - a) / authRate
    if wa < wait then wait = wa end
  end
  if wait == math.huge then return {'NO_CAPACITY'} end
  local waitMs = math.max(1, math.ceil(wait * 1000))
  if cls == 'auth' and hold > 0 then redis.call('HSET', KEYS[3], 'hold', tostring(now + waitMs + hold)) end
  return {'WAIT', tostring(waitMs), tostring(total)}
end
total = count(KEYS[2], nowMin, oldest, nowMin, n)
return {'GRANTED', source, tostring(total)}
`;

/** ARGV: nowMs, window, minute1, count1, minute2, count2, ... Returns {SEEDED|ALREADY, total}. */
export const SEED_LUA = `${PRUNE}
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local nowMin = math.floor(now / 60000)
if redis.call('HGET', KEYS[1], 'rebuilt') == '1' then
  local total = prune(KEYS[2], nowMin, window)
  return {'ALREADY', tostring(total)}
end
redis.call('DEL', KEYS[2])
local cutoff = nowMin - window
redis.call('HSET', KEYS[2], 'oldest', cutoff + 1, 'total', 0)
local total = 0
for i = 3, #ARGV, 2 do
  local minute = tonumber(ARGV[i])
  local c = tonumber(ARGV[i + 1])
  if minute > cutoff and c > 0 then total = count(KEYS[2], minute, cutoff + 1, nowMin, c) end
end
redis.call('HSET', KEYS[1], 'rebuilt', '1', 'rebuiltAt', tostring(now))
return {'SEEDED', tostring(total)}
`;

/** ARGV: nowMs, window, minute1, count1, ... Returns {OK, total} or {REBUILD_REQUIRED}. */
export const ADD_USAGE_LUA = `${PRUNE}
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
if redis.call('HGET', KEYS[1], 'rebuilt') ~= '1' then return {'REBUILD_REQUIRED'} end
local nowMin = math.floor(now / 60000)
local total, oldest = prune(KEYS[2], nowMin, window)
local cutoff = nowMin - window
for i = 3, #ARGV, 2 do
  local minute = tonumber(ARGV[i])
  local c = tonumber(ARGV[i + 1])
  if minute > cutoff and c > 0 then total = count(KEYS[2], minute, oldest, nowMin, c) end
end
return {'OK', tostring(total)}
`;

/** ARGV: nowMs, window, providerSent. Returns {OK, total} or {REBUILD_REQUIRED}. */
export const TOP_UP_LUA = `${PRUNE}
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local sent = tonumber(ARGV[3])
if redis.call('HGET', KEYS[1], 'rebuilt') ~= '1' then return {'REBUILD_REQUIRED'} end
local nowMin = math.floor(now / 60000)
local total, oldest = prune(KEYS[2], nowMin, window)
if sent > total then total = count(KEYS[2], nowMin, oldest, nowMin, sent - total) end
return {'OK', tostring(total)}
`;

/** ARGV: nowMs, window. Returns {OK, total} or {REBUILD_REQUIRED}. */
export const USAGE_LUA = `${PRUNE}
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
if redis.call('HGET', KEYS[1], 'rebuilt') ~= '1' then return {'REBUILD_REQUIRED'} end
local total = prune(KEYS[2], math.floor(now / 60000), window)
return {'OK', tostring(total)}
`;
