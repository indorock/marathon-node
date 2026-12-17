-- Earlier B2 Run imports only enabled 6K templates. Leave other distances alone.
UPDATE templates SET enabled = true
WHERE NOT enabled AND (
  distance BETWEEN 4995 AND 5005
  OR distance BETWEEN 9995 AND 10005
  OR distance BETWEEN 21093 AND 21103
);
