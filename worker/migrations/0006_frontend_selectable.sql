-- OpenDrive v1.5: Frontend-selectable upload routing rules & storage drivers (additive, safe on live)
ALTER TABLE storage_instances ADD COLUMN frontend_selectable INTEGER NOT NULL DEFAULT 0;
ALTER TABLE storage_instances ADD COLUMN frontend_label TEXT;
ALTER TABLE storage_routes ADD COLUMN frontend_selectable INTEGER NOT NULL DEFAULT 0;
ALTER TABLE storage_routes ADD COLUMN frontend_label TEXT;
ALTER TABLE storage_routes ADD COLUMN frontend_description TEXT;
