import crypto from 'node:crypto';

function matchesHealthToken(supplied,expected) {
  if(typeof supplied!=='string'||typeof expected!=='string'||!expected)return false;
  const suppliedHash=crypto.createHash('sha256').update(supplied).digest();
  const expectedHash=crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(suppliedHash,expectedHash);
}

export function createDatabaseHealthHandler({token,query}) {
  return async function databaseHealth(req,res) {
    res.set('Cache-Control','no-store');
    res.set('X-Content-Type-Options','nosniff');
    if(!token)return res.status(503).json({ok:false});
    if(!matchesHealthToken(req.get('x-club-monitor-token'),token))
      return res.status(401).json({ok:false});
    try {
      await query();
      return res.status(200).json({ok:true});
    } catch {
      return res.status(503).json({ok:false});
    }
  };
}
