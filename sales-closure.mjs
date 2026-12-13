// The browser timer is only presentation; this server guard is authoritative.
// Explicit +03:00 offsets keep the Moscow sale window independent of server timezone.
const OPENS_AT = Date.parse('2026-12-10T12:00:00+03:00');
const CLOSES_AT = Date.parse('2026-12-12T21:00:00+03:00');

export function isSaleClosedForNewOrders(now=Date.now()) {
  return !Number.isFinite(now)||now>=CLOSES_AT;
}

export function rejectClosedSales(req,res,next,now=Date.now()) {
  // Existing order recovery stays available; only new orders wait for opening.
  if(req.method==='OPTIONS'||req.path!=='/session')return next();
  if(!Number.isFinite(now))return res.set('Cache-Control','no-store').status(503).json({
    code:'SALES_SCHEDULE_UNAVAILABLE',
    message:'Не удалось проверить расписание продаж'
  });
  if(now>=OPENS_AT)return next();
  return res.set('Cache-Control','no-store').status(403).json({
    code:'SALES_NOT_OPEN',
    message:'Продажи откроются 10 декабря в 12:00 по Москве'
  });
}
