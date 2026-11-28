import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const html=readFileSync(new URL('./index.html',import.meta.url),'utf8');
const start=html.indexOf('const CLUB_LINKS=');
const end=html.indexOf('\nfunction applyTariff()',start);
const code=html.slice(start,end);
const dashboardStart=html.indexOf('<div class="screen" id="screen-dashboard">');
const dashboardFooterStart=html.indexOf('<div class="app-footer">',dashboardStart);
const dashboardFooterEnd=html.indexOf('<div class="footer-bottom">',dashboardFooterStart);
const memberFooter=html.slice(dashboardFooterStart,dashboardFooterEnd);

test('member footer links to human support and no longer links to the support bot',()=>{
  assert.notEqual(dashboardStart,-1);
  assert.notEqual(dashboardFooterStart,-1);
  assert.notEqual(dashboardFooterEnd,-1);
  assert.match(memberFooter,/<a href="https:\/\/t\.me\/zabota_veramlgn"[^>]*>Служба заботы в Telegram<\/a>/);
  assert.match(memberFooter,/<a href="https:\/\/vk\.ru\/id1104540344"[^>]*>Служба заботы ВКонтакте<\/a>/);
  assert.doesNotMatch(memberFooter,/help_club_fabrika_zagotovok_bot|Бот службы заботы/);
});

function fixture(tariff='premium'){
  const elements=new Map();
  const get=id=>{
    if(!elements.has(id)) elements.set(id,{
      hidden:false,href:undefined,textContent:'',
      removeAttribute(name){delete this[name];},
      showModal(){this.open=true;}
    });
    return elements.get(id);
  };
  const context=vm.createContext({
    currentTariff:tariff,
    toast(message){context.lastToast=message;},
    document:{getElementById:get}
  });
  vm.runInContext(code,context);
  return {context,get,open(kind){vm.runInContext(`openClubLinks(${JSON.stringify(kind)})`,context);}};
}

test('care shows exact Telegram and VK destinations without MAX or pending placeholder',()=>{
  const f=fixture();f.open('care');
  assert.equal(f.get('clubLinksTelegram').href,'https://t.me/zabota_veramlgn');
  assert.equal(f.get('clubLinksVk').href,'https://vk.ru/id1104540344');
  assert.equal(f.get('clubLinksVk').hidden,false);
  assert.equal(f.get('clubLinksMax').hidden,true);
  assert.equal(f.get('clubLinksMaxPending').hidden,true);
  assert.equal(f.get('clubLinksDialog').open,true);
  assert.match(html,/<a[^>]*id="clubLinksVk"[^>]*rel="noopener noreferrer"[^>]*>/);
});

test('switching care to channel or chat preserves their Telegram/MAX links and hides VK',()=>{
  const f=fixture();
  for(const kind of ['channel','chat']){
    f.open('care');f.open(kind);
    assert.match(f.get('clubLinksTelegram').href,/^https:\/\/t\.me\//);
    assert.match(f.get('clubLinksMax').href,/^https:\/\/max\.ru\//);
    assert.equal(f.get('clubLinksMax').hidden,false);
    assert.equal(f.get('clubLinksVk').hidden,true);
    assert.equal(f.get('clubLinksVk').href,undefined);
    f.open('care');
    assert.equal(f.get('clubLinksMax').href,undefined);
    assert.equal(f.get('clubLinksVk').hidden,false);
  }
});

test('basic users keep care access but cannot open premium chat',()=>{
  const f=fixture('basic');f.open('chat');
  assert.equal(f.get('clubLinksDialog').open,undefined);
  assert.equal(f.context.lastToast,'Чат доступен только в расширенном тарифе');
  f.open('care');
  assert.equal(f.get('clubLinksDialog').open,true);
  assert.equal(f.get('clubLinksVk').hidden,false);
});
