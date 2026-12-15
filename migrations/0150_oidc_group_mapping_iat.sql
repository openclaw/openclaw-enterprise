-- Keep the signed NumericDate precision, including fractional seconds.
ALTER TABLE occ.account ADD COLUMN group_mapping_iat double precision;
