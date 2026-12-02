import json
from pathlib import Path
r=Path('Z:/endfieldgamedata'); p=Path.cwd()
for name in ['FactoryBuildingTable','ItemTable','FactoryItemTable','I18nTextTable_CN']:
 a=json.loads((p/'data/tables'/f'{name}.json').read_text('utf-8')); b=json.loads((r/'tables/1.6.3_11010254-4/Table'/f'{name}.json').read_text('utf-8'))
 print(name, type(b).__name__, len(a),len(b), 'sample',str(next(iter(b.items())))[:600]); print('added',list(b.keys()-a.keys())[:15])
idx=json.loads((p/'assets/blueprint_source/index.json').read_text('utf-8'))
print('paths', [(k,v['path']) for k,v in list(idx.items())[::60]])
s=r/'original/assets/beyond/dynamicassets/gameplay/ui/sprites/blueprint/bg_logistic_log_conditioner.png.subassets'
print('subassets',[(str(x.relative_to(s)),x.stat().st_size) for x in s.rglob('*')])
m=json.loads((r/'manifest.json').read_text('utf-8')); print('manifest groups',m.keys(),m['files'].keys())
for group in ['images','tables']:
 d=m['files'].get(group,{}); matches=[(k,v) for k,v in d.items() if ('bg_logistic_log_conditioner' in k or 'FactoryBuildingTable' in k or 'item_iron_nugget' in k)]
 print(group,str(matches)[:3500])
