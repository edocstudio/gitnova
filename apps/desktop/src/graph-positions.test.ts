import {expect,it} from 'vitest';
import {GraphPositions} from './graph-positions';
import type {GraphSession} from './History';

it('restores exact graph anchors across selection updates and isolates new pages and revisions',()=>{
  const positions=new GraphPositions();
  const session={rows:[],revision:1,scroll:0,selected:null,base:0,page:{} as GraphSession['page']};
  positions.save(session,91,'abc',19);
  expect(session.scroll).toBe(0);
  expect(positions.restore({...session,selected:'new'})).toMatchObject({selected:'new',scroll:91,anchor:'abc',anchorOffset:19});
  expect(positions.restore({...session,revision:2})?.scroll).toBe(0);
  expect(positions.restore({...session,rows:[]})?.scroll).toBe(0);
  expect(positions.restore(undefined)).toBeUndefined();
});
