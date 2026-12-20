import {it,expect} from 'vitest';
import {summarizeProblem} from './ProblemBanner';

it('keeps short errors intact and surfaces the Git error from long progress output',()=>{
  expect(summarizeProblem('No remote')).toEqual({compact:'No remote',hasDetails:false});
  expect(summarizeProblem('From origin\n  main -> origin/main\nerror: cannot lock ref\nmore details'))
    .toEqual({compact:'error: cannot lock ref',hasDetails:true});
  expect(summarizeProblem('x'.repeat(4096)).compact.length).toBeLessThanOrEqual(180);
});
