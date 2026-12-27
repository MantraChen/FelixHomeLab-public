import test from 'node:test';
import assert from 'node:assert/strict';
import { adapt } from '../infra/ops-guard/card.mjs';

test('storage alerts preserve source styling and use the dedicated dashboard', () => {
  const row = content => ({columns: [{}, {elements:[{content},{content}]}]});
  const original = {msg_type:'interactive', card:{schema:'2.0', config:{summary:{}},
    header:{title:{},subtitle:{},template:'red'},body:{elements:[row('old'),{tag:'hr'},
    row('[detail](https://example.org/d/x99-host/x99-host?viewPanel=3&from=1) · [disk](old)')]}}};
  const {card} = adapt(original,{detail:'checked',correction:true});
  assert.equal(card.header.template,'red');
  assert.match(card.header.title.content,/更正/);
  assert.equal(card.body.elements[0].columns[1].elements[1].content,'checked');
  assert.equal(card.body.elements[2].columns[1].elements[0].content,'[detail](https://example.org/d/x99-storage-guard/x99-storage-guard?from=1)');
});
