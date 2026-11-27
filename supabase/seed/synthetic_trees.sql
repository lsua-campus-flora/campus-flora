-- SYNTHETIC staging seed (generated). Not real campus trees. Never load into production.
set search_path = public, extensions;
insert into science.taxon (scientific_name, rank, source) values
('Quercus virginiana', 'species', 'synthetic fixture'),
('Lagerstroemia indica', 'species', 'synthetic fixture'),
('Sabal palmetto', 'species', 'synthetic fixture'),
('Pinus taeda', 'species', 'synthetic fixture'),
('Magnolia', 'genus', 'synthetic fixture'),
('Taxodium distichum', 'species', 'synthetic fixture')
on conflict do nothing;

insert into science.tree (tree_code, geom, position_uncertainty_m, position_method, growth_form, lifecycle_status, visibility, accepted_taxon_id, merged_into_id)
values ('LSUA-T-000001', st_setsrid(st_makepoint(-92.45, 31.24), 4326), 4, 'imported', 'single_stem',
  'active', 'public', (select id from science.taxon where scientific_name = 'Quercus virginiana' and rank = 'species'), null)
on conflict (tree_code) do nothing;

insert into science.tree (tree_code, geom, position_uncertainty_m, position_method, growth_form, lifecycle_status, visibility, accepted_taxon_id, merged_into_id)
values ('LSUA-T-000002', st_setsrid(st_makepoint(-92.449937, 31.24), 4326), 4, 'imported', 'single_stem',
  'active', 'public', (select id from science.taxon where scientific_name = 'Quercus virginiana' and rank = 'species'), null)
on conflict (tree_code) do nothing;

insert into science.tree (tree_code, geom, position_uncertainty_m, position_method, growth_form, lifecycle_status, visibility, accepted_taxon_id, merged_into_id)
values ('LSUA-T-000003', st_setsrid(st_makepoint(-92.449874, 31.240009), 4326), 4, 'imported', 'single_stem',
  'active', 'public', (select id from science.taxon where scientific_name = 'Quercus virginiana' and rank = 'species'), null)
on conflict (tree_code) do nothing;

insert into science.tree (tree_code, geom, position_uncertainty_m, position_method, growth_form, lifecycle_status, visibility, accepted_taxon_id, merged_into_id)
values ('LSUA-T-000004', st_setsrid(st_makepoint(-92.4504201, 31.2402706), 4326), 4, 'imported', 'multistem',
  'active', 'public', (select id from science.taxon where scientific_name = 'Lagerstroemia indica' and rank = 'species'), null)
on conflict (tree_code) do nothing;

insert into science.tree (tree_code, geom, position_uncertainty_m, position_method, growth_form, lifecycle_status, visibility, accepted_taxon_id, merged_into_id)
values ('LSUA-T-000005', st_setsrid(st_makepoint(-92.4491598, 31.2394587), 4326), 4, 'imported', 'palm',
  'active', 'public', (select id from science.taxon where scientific_name = 'Sabal palmetto' and rank = 'species'), null)
on conflict (tree_code) do nothing;

insert into science.tree (tree_code, geom, position_uncertainty_m, position_method, growth_form, lifecycle_status, visibility, accepted_taxon_id, merged_into_id)
values ('LSUA-T-000006', st_setsrid(st_makepoint(-92.4512602, 31.2391881), 4326), 10, 'imported', 'single_stem',
  'active', 'public', (select id from science.taxon where scientific_name = 'Pinus taeda' and rank = 'species'), null)
on conflict (tree_code) do nothing;

insert into science.tree (tree_code, geom, position_uncertainty_m, position_method, growth_form, lifecycle_status, visibility, accepted_taxon_id, merged_into_id)
values ('LSUA-T-000007', st_setsrid(st_makepoint(-92.4484247, 31.2410825), 4326), 4, 'imported', 'single_stem',
  'provisional', 'public', (select id from science.taxon where scientific_name = 'Magnolia' and rank = 'genus'), null)
on conflict (tree_code) do nothing;

insert into science.tree (tree_code, geom, position_uncertainty_m, position_method, growth_form, lifecycle_status, visibility, accepted_taxon_id, merged_into_id)
values ('LSUA-T-000008', st_setsrid(st_makepoint(-92.4499685, 31.2399639), 4326), 4, 'imported', 'single_stem',
  'provisional', 'public', null, null)
on conflict (tree_code) do nothing;

insert into science.tree (tree_code, geom, position_uncertainty_m, position_method, growth_form, lifecycle_status, visibility, accepted_taxon_id, merged_into_id)
values ('LSUA-T-000009', st_setsrid(st_makepoint(-92.449979, 31.240018), 4326), 4, 'imported', 'single_stem',
  'active', 'hidden', (select id from science.taxon where scientific_name = 'Taxodium distichum' and rank = 'species'), null)
on conflict (tree_code) do nothing;

insert into science.tree (tree_code, geom, position_uncertainty_m, position_method, growth_form, lifecycle_status, visibility, accepted_taxon_id, merged_into_id)
values ('LSUA-T-000010', st_setsrid(st_makepoint(-92.4499265, 31.240009), 4326), 4, 'imported', 'single_stem',
  'merged', 'public', (select id from science.taxon where scientific_name = 'Quercus virginiana' and rank = 'species'), (select id from science.tree where tree_code = 'LSUA-T-000002'))
on conflict (tree_code) do nothing;

select setval('science.tree_code_seq', greatest((select max(substr(tree_code, 8)::int) from science.tree), 1));
