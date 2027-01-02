import assert from 'node:assert';
import { createRequire } from 'node:module';
const { _test } = createRequire(import.meta.url)('../api/sources.js');
const { competitionInfo, scoreFrom, decorateMatch, medianStart, annotateProof } = _test;
// taxonomy
assert.equal(competitionInfo('England-Premier League','football').competition,'Premier League');
assert.equal(competitionInfo('English Premier League','football').competition,'Premier League');
assert.equal(competitionInfo('Scottish Premier League','football').competition,'Scottish Premier League');
assert.equal(competitionInfo('LaLiga EA Sports','football').competition,'La Liga');
assert.equal(competitionInfo('Spanish La Liga 2','football').competition,'LaLiga 2');
assert.equal(competitionInfo('Serie A Streams','').competition,'Serie A');
assert.equal(competitionInfo('France-Ligue 1','football').competition,'Ligue 1');
assert.equal(competitionInfo('','Ligue 2').competition,'Ligue 2');
assert.equal(competitionInfo('','Ligue 2').sport,'football');
assert.equal(competitionInfo('Bundesliga','football').competition,'Bundesliga');
assert.equal(competitionInfo('UCL','football').competition,'UEFA Champions League');
assert.equal(competitionInfo('Australian Big Bash League','cricket').competition,'Big Bash League');
assert.equal(competitionInfo('German BBL','basketball').competition,'German BBL');
assert.equal(competitionInfo('BBL','basketball').competition,'BBL'); // not cricket
assert.equal(competitionInfo('IPL','cricket').format,'T20');
assert.equal(competitionInfo('','cricket','India','Australia').competition,'');
assert.equal(competitionInfo('Test Championship','cricket').format,'Test');
assert.equal(competitionInfo('Formula 1','motorsport','Bahrain GP','Qualifying').session,'Qualifying');
assert.equal(competitionInfo('VNL','volleyball').competition,'Volleyball Nations League');
// score: absent never fake, fx1 string score/minute
assert.equal(scoreFrom({}),null);
assert.equal(scoreFrom({home_score:null,away_score:null}),null);
const sc=scoreFrom({score:'2-3',minute:'90+6',status:'2H'});
assert.deepEqual([sc.scoreHome,sc.scoreAway,sc.minute,sc.period],[2,3,96,'2H']);
assert.ok(sc.scoreAt>0);
// proof honesty
assert.equal(annotateProof({kind:'dami',ref:'x'},3,false).prerollRisk,true);
assert.equal(annotateProof({kind:'fx1',ref:'x'},0,true).segmentProven,true);
assert.equal(annotateProof({kind:'fx1',ref:'x'},3,true).segmentProven,undefined);
// median prefer dated legs
assert.equal(medianStart([{ts:100,tag:'falcon'},{ts:200,tag:'ppv'},{ts:300,tag:'reed'}]),300);
assert.equal(medianStart([{ts:100,tag:'falcon'}]),100);
assert.equal(medianStart([]),null);
// decorate bigScore/startUnknown/sport canonical
const m=decorateMatch({home:'A',away:'B',league:'Premier League Streams',sport:'Soccer',status:'live',startTs:null,sources:[{kind:'fx1'}]});
assert.equal(m.competition,'Premier League'); assert.equal(m.sport,'football');
assert.equal(m.startUnknown,true); assert.ok(m.bigScore>=100);
console.log('live taxonomy tests ok');
