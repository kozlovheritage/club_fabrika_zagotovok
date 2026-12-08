// The browser timer is only presentation; this server guard is authoritative.
// Explicit +03:00 offsets keep the Moscow sale window independent of server timezone.
const OPENS_AT = Date.parse('2026-12-10T12:00:00+03:00');
const CLOSES_AT = Date.parse('2026-12-12T21:00:00+03:00');

export function rejectClosedSales(req,res,next,now=Date.now()) {
  // Existing order recovery stays available; only creating a fresh order is scheduled.
  if(req.method==='OPTIONS'||req.path!=='/session')return next();
  if(Number.isFinite(now)&&now>=OPENS_AT&&now<CLOSES_AT)return next();
  const notYetOpen=Number.isFinite(now)&&now<OPENS_AT;
  return res.set('Cache-Control','no-store').status(403).json({
    code:notYetOpen?'SALES_NOT_OPEN':'SALES_CLOSED',
    message:notYetOpen?'Продажи откроются 10 декабря в 12:00 по Москве':'Продажи закрыты'
  });
}
