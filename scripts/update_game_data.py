"""Synchronize editor inputs from an extracted Endfield dataset; never modifies the source.
Run with --apply after reviewing the dry-run summary.
"""
import argparse
import hashlib
import json
from pathlib import Path
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]

def load(path):
    return json.loads(path.read_text(encoding='utf-8-sig'))

def encoded(value):
    return (json.dumps(value, ensure_ascii=False, indent=2) + '\n').encode('utf-8')

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', type=Path, required=True)
    parser.add_argument('--version', default='1.6.3_11010254-4')
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    source = args.source
    source_manifest = load(source / 'manifest.json')
    tables_root = source / 'tables' / args.version / 'Table'
    old = {p.stem: load(p) for p in (ROOT / 'data/tables').glob('*.json')}
    tables = {name: load(tables_root / (name + '.json')) for name in old}
    changes = {}
    for name, value in tables.items():
        changes[name] = {'old': len(old[name]), 'source': len(value),
                         'added': sorted(value.keys() - old[name].keys()),
                         'removed': sorted(old[name].keys() - value.keys()),
                         'changed': sum(old[name][k] != value[k] for k in value.keys() & old[name].keys())}
    # Keep localized strings referenced by any packaged table, including all newly added records.
    text_ids = set()
    def collect(value):
        if isinstance(value, dict):
            if 'id' in value and 'text' in value:
                text_ids.add(str(value['id']))
            for child in value.values(): collect(child)
        elif isinstance(value, list):
            for child in value: collect(child)
    for name, value in tables.items():
        if name != 'I18nTextTable_CN': collect(value)
    tables['I18nTextTable_CN'] = {key: value for key, value in tables['I18nTextTable_CN'].items()
                                  if key in text_ids or key in old['I18nTextTable_CN']}
    writes = {}
    def stage(path, data):
        writes[path] = data
    for name, value in tables.items():
        stage(ROOT / 'data/tables' / (name + '.json'), encoded(value))
    sprite_root = ROOT / 'assets/blueprint_source'
    index = load(sprite_root / 'index.json')
    missing_sprites, refreshed_sprites, added_sprites = [], [], []
    def original_texture(asset_path):
        if not asset_path: return None
        path = source / 'original' / asset_path
        if path.is_file(): return path
        directory = path.with_name(path.name + '.subassets') / 'Texture2D'
        candidates = sorted(directory.glob('*.png')) if directory.is_dir() else []
        if len(candidates) == 1: return candidates[0]
        return None
    for key, record in index.items():
        src = original_texture(record.get('path'))
        if src is None:
            continue  # Extracted prefab/atlas pieces retain their audited metadata and original PNG.
        with Image.open(src) as image:
            size = image.size
        if size != (record['width'], record['height']):
            # Original Texture2D exports can include atlas extrusion (e.g. 132px texture vs 128px
            # Sprite). Preserve the audited Sprite crop and nine-slice border instead of guessing.
            continue
        data = src.read_bytes()
        destination = sprite_root / record['file']
        if destination.read_bytes() != data:
            stage(destination, data)
            refreshed_sprites.append(key)
    substituted_sprites = []
    for building in tables['FactoryBuildingTable'].values():
        name = building['iconOnPanel']
        for bucket, folder in [('machine_icon', 'buildingpanelicon'), ('machine_big', 'buildingpaneliconbig')]:
            key = f'{bucket}/{name}'
            if key in index: continue
            asset_path = f'assets/beyond/dynamicassets/gameplay/ui/sprites/factory/{folder}/{name}.png'
            src = original_texture(asset_path)
            if src is None:
                # 1.7.x ships some device icons only in the rendered image export (images/icon), because
                # their Unity sprite bundles are not part of the original-asset extract.
                fallback = source / 'images/icon' / (name + '.png')
                if fallback.is_file():
                    src = fallback
                    substituted_sprites.append({'key': key, 'file': f'images/icon/{name}.png'})
                else:
                    missing_sprites.append(key)
                    continue
            with Image.open(src) as image:
                width, height = image.size
            record = {'path': asset_path, 'file': f'{bucket}/{name}.png', 'width': width, 'height': height,
                      'border': [0, 0, 0, 0], 'pixelsPerUnit': 100, 'objectId': ''}
            index[key] = record
            stage(sprite_root / record['file'], src.read_bytes())
            added_sprites.append(key)
    required_missing = [key for key in missing_sprites if key.startswith('machine_icon/')]
    if required_missing:
        raise ValueError('Required building icons missing: ' + ', '.join(required_missing))
    stage(sprite_root / 'index.json', encoded(index))
    items = tables['ItemTable']
    wanted = set(tables['FactoryItemTable'])
    # Preserve the existing custom icon catalog and include every recipe/material/container reference.
    wanted.update(iid for iid, item in items.items()
                  if (ROOT / 'assets/item' / (item.get('iconId', iid) + '.png')).is_file())
    def item_refs(value):
        if isinstance(value, dict):
            for key, child in value.items():
                if isinstance(child, str) and child in items: wanted.add(child)
                else: item_refs(child)
        elif isinstance(value, list):
            for child in value: item_refs(child)
    for name, table in tables.items():
        if name not in ('ItemTable', 'I18nTextTable_CN'): item_refs(table)
    audit_old = load(ROOT / 'data/icon_audit.json')
    overrides = {row['id']: row['recoveredIcon'] for row in audit_old.get('items', [])
                 if row.get('status') == 'same_id_original_sprite' and row.get('recoveredIcon')}
    missing_items, copied_items = [], []
    for iid in sorted(wanted):
        item = items.get(iid, {})
        icon = item.get('iconId') or overrides.get(iid) or iid
        destination = ROOT / 'assets/item' / (icon + '.png')
        src = source / 'images/item' / (icon + '.png')
        if src.is_file():
            data = src.read_bytes()
            with Image.open(src) as image: image.verify()
            if not destination.is_file() or destination.read_bytes() != data:
                stage(destination, data)
                copied_items.append(icon)
        elif not destination.is_file():
            missing_items.append({'id': iid, 'iconId': icon, 'status': 'missing'})
    audit_items = missing_items + [
        {'id': iid, 'status': 'same_id_original_sprite', 'recoveredIcon': icon}
        for iid, icon in overrides.items() if not items.get(iid, {}).get('iconId')
        and ((ROOT / 'assets/item' / (icon + '.png')).is_file()
             or (ROOT / 'assets/item' / (icon + '.png')) in writes)]
    stage(ROOT / 'data/icon_audit.json', encoded({'gameVersion': source_manifest['game_version'],
          'sourceVersion': args.version, 'items': audit_items}))
    # Localization source contains the entire game's text, while the editor ships a reference subset.
    text_changes = changes['I18nTextTable_CN']
    text_changes['addedCount'] = len(text_changes.pop('added'))
    text_changes['removedCount'] = len(text_changes.pop('removed'))
    text_changes['packaged'] = len(tables['I18nTextTable_CN'])
    report = {'gameVersion': source_manifest['game_version'], 'sourceVersion': args.version,
              'source': str(source), 'tables': changes, 'localizedStrings': len(tables['I18nTextTable_CN']),
              'refreshedSprites': refreshed_sprites, 'addedSprites': added_sprites,
              'substitutedSprites': substituted_sprites,
              'optionalMissingSprites': missing_sprites, 'updatedItemIcons': sorted(set(copied_items)),
              'missingItemIcons': missing_items}
    stage(ROOT / 'data/game_data_version.json', encoded({'gameVersion': source_manifest['game_version'],
          'sourceVersion': args.version, 'tableCount': len(tables)}))
    print(json.dumps({'version': args.version, 'tables': {k: [v['old'],v['source']] for k,v in changes.items()},
          'localizedStrings': report['localizedStrings'], 'refreshedSprites': len(refreshed_sprites),
          'addedSprites': added_sprites, 'substitutedSprites': substituted_sprites, 'missingSprites': missing_sprites,
          'updatedItemIcons': len(set(copied_items)), 'missingItemIcons': missing_items,
          'filesToWrite': len(writes), 'apply': args.apply}, ensure_ascii=False, indent=2), flush=True)
    if args.apply:
        # All source validation happens above, before touching packaged inputs.
        for path, data in writes.items():
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        checksum_path = ROOT / 'data/input_checksums.json'
        paths = set(load(checksum_path))
        for bucket in ('assets', 'data'):
            paths.update(p.relative_to(ROOT).as_posix() for p in (ROOT / bucket).rglob('*')
                         if p.is_file() and p != checksum_path and '__pycache__' not in p.parts)
        checksums = {name: hashlib.sha256((ROOT / name).read_bytes()).hexdigest()
                     for name in sorted(paths) if (ROOT / name).is_file()}
        checksum_path.write_bytes(encoded(checksums))
        report_path = ROOT / f'docs/game-data-update-{source_manifest["game_version"]}.json'
        report_path.write_bytes(encoded(report))
        print(f'Updated {len(writes)} files; verified input manifest now has {len(checksums)} entries.', flush=True)

if __name__ == '__main__':
    main()
