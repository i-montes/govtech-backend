# Departamento y DIVIPOLA en cada ayuda

## Problema

`/public/catalogos/ciudades?demo=1` mostraba Armenia como «ANTIOQUIA, 05059». Las ayudas de Armenia son de Armenia, Quindío (63001).

La tabla `ayudas` solo guardaba el nombre del municipio. El catálogo buscaba el departamento y el código en `rud_municipio` por ese nombre. El RUD tiene dos Armenias con la misma fecha de corte: Quindío (63001, 41.195 personas damnificadas) y Antioquia (05059, 8). La consulta devolvía cualquiera de las dos.

## Decisión

Cada ayuda guarda su territorio por código: dos columnas nuevas en `ayudas`.

- `divipola`: código DANE del municipio, de 5 dígitos.
- `departamento`: nombre del departamento, tomado del RUD por código (nunca por nombre).

No se desempata por número de damnificados ni por ninguna otra regla, porque cualquiera de esas reglas sería una suposición.

## Cambios

- **Migración `0011_ayudas_territorio`:** `ALTER TABLE ayudas ADD departamento`, `ADD divipola`. Solo agrega columnas vacías.
- **Catálogo (`catalogoCiudades`):** devuelve `departamento` y `divipola` de las ayudas y agrupa por municipio, departamento y código. Así dos homónimos salen como ciudades distintas.
- **`POST /entregas` e importación de ayudas:** aceptan `departamento` y `divipola`, ambos opcionales. `divipola` debe tener 5 dígitos.
- **Pipeline:**
  - `p01` (agregados reales de Cali), `p12` (Cali) y `p12b` (Pereira, Manizales y Armenia) guardan el código de cada ayuda.
  - `completar_departamento` y el exportador ponen el departamento por código.
  - El exportador lleva ambas columnas a D1.
- **Datos de prueba (`seed/synthetic.sql`):** Cali 76001, Yumbo 76892, Palmira 76520, Jamundí 76364. Los cuatro códigos salen del RUD.

## Datos ya cargados en producción

Las ayudas cargadas antes de este cambio no tienen código. Se completan una sola vez por municipio, con el código que usó el generador (`p12`: Cali 76001; `p12b`: Pereira 66001, Manizales 17001, Armenia 63001), y el departamento se toma del RUD por código.

## Fuera de alcance

Las demás rutas de la parte 1 (`panorama`, `consulta`, `impacto`) siguen filtrando por el nombre de la ciudad. Hoy no hay homónimos entre las ciudades con ayudas. Si llega a haberlos, el parámetro `ciudad` tendría que aceptar el código.
