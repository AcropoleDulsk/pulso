# Guía Rápida del Anfitrión — PULSO Tor y PULSO Local / Túnel

[Português (BR)](../pt-br/host-quickstart.md) · [English](../en/host-quickstart.md) · [Español](./host-quickstart.md) · [简体中文](../zh-CN/host-quickstart.md)

Esta guía explica, en lenguaje claro y sin necesidad de abrir una terminal, cómo un **Anfitrión** descarga, abre y cierra de forma segura **PULSO Tor** (**Modo Tor**) o **PULSO Local / Túnel** (**Modo Normal**).

> [!TIP]
> Antes de abrir cualquier archivo descargado, recomendamos verificar su firma criptográfica en la [Guía de verificación, uso offline y bridges](./verification-offline-bridges.md).

---

## 1. ¿Qué versión de escritorio descargar?

Los archivos oficiales siguen el formato `pulso-tor-vX.Y.Z-<sistema>.<ext>` y `pulso-local-vX.Y.Z-<sistema>.<ext>` en la página oficial de releases (o en los espejos alternativos para **PULSO Tor**):

- **PULSO Tor** (**Modo Tor**): ideal para publicar una **Sala** en una dirección `.onion` sin exponer tu dirección IP ni dejar rastros en el equipo. Admite únicamente **Mensajes Efímeros** de texto (sin **Videollamada**) y el **Invitado** se conecta mediante **Tor Browser**.
- **PULSO Local / Túnel** (**Modo Normal**): ideal cuando estás detrás de un router doméstico o CGNAT y deseas compartir una **Sala** accesible en cualquier navegador estándar, con **Mensajes Efímeros** y **Videollamada** opcional.

| Sistema operativo | Archivo a descargar |
| :--- | :--- |
| **macOS** (Apple Silicon `arm64` o Intel `x64`) | `.dmg` |
| **Windows** (`x64`) | Instalador `.exe` o paquete portátil `.zip` (sin instalación) |
| **Linux** (`x64` o `arm64`) | `.AppImage` (portátil) o `.deb` (Ubuntu/Debian) |

---

## 2. Cómo abrir en la v1 en 3 pasos (sin certificado de pago)

En la v1, los binarios todavía no incluyen certificados comerciales de pago de Apple o Microsoft. Por ello, al **abrir por primera vez**, el sistema operativo muestra un aviso estándar de seguridad. Sigue estos 3 pasos sin usar terminal:

### macOS Sequoia (Gatekeeper)

Los archivos `.dmg` de PULSO vienen prefirmados de forma ad-hoc en compilación para funcionar en Apple Silicon e Intel. La primera vez:

1. Abre el archivo `.dmg`, arrastra PULSO a **Aplicaciones** (o ábrelo directamente desde una memoria USB) y haz doble clic. Cuando aparezca el aviso de desarrollador no identificado, haz clic en **OK** (o **Aceptar**).
2. Abre **Ajustes del Sistema** (menú de Apple arriba a la izquierda) y entra en **Privacidad y Seguridad**.
3. Desplázate hasta **Seguridad**, haz clic en **Abrir de todos modos** junto al aviso de PULSO y confirma con tu huella o contraseña del Mac. A partir de la segunda vez se abrirá directamente.

### Windows (SmartScreen)

Puedes ejecutar el instalador `.exe` o descomprimir el `.zip` portátil en cualquier carpeta o USB y abrir `pulso-desktop.exe`:

1. Haz doble clic en el archivo descargado. Si aparece la pantalla azul de **Microsoft Defender SmartScreen** (*"Windows protegió su PC"*), no la cierres.
2. Haz clic en el enlace **Más información** debajo del aviso.
3. Haz clic en el botón **Ejecutar de todas formas** que aparece abajo.

### Linux (`.AppImage` o `.deb`)

- **Con `.AppImage` (sin instalación):** haz clic derecho sobre el `.AppImage` en tu gestor de archivos > **Propiedades** > **Permisos** > marca **Permitir ejecutar el archivo como un programa** (o equivalente), cierra la ventana y haz doble clic.
- **Con `.deb` (Ubuntu / Debian / Mint):** haz doble clic en el `.deb` para abrir el instalador gráfico del sistema y pulsa **Instalar**.

---

## 3. Usando PULSO Tor (Modo Tor)

1. Abre **PULSO Tor**. Antes de iniciar la **Instancia**, elige el modo de conexión:
   - **Conexión directa:** opción rápida para redes sin censura.
   - **Snowflake integrado:** evasión automática de censura en 1 clic mediante `lyrebird`.
   - **Bridge personalizada:** pega líneas obtenidas en los canales oficiales descritos en la [Guía de bridges y uso offline](./verification-offline-bridges.md). Permanecen solo en RAM y en un directorio temporal purgado al cerrar.
2. Haz clic en **Iniciar Instancia Tor** y observa el progreso legible en el panel (nunca expone direcciones IP de bridges).
   - Si la red bloquea el tráfico Tor directo y el arranque se detiene, aparecerá una alerta con el botón de 1 clic **Reiniciar con Snowflake (anti-censura)** o **Pegar bridge personalizada**.
3. Cuando la dirección `.onion` esté lista, tu navegador predeterminado abrirá la **Sala** en `127.0.0.1` automáticamente (o pulsa **Abrir Sala en el navegador**).
4. Crea la **Sala** y comparte el **Código de la Sala** y la dirección `.onion` con el **Invitado** para que abra en **Tor Browser**. Todos los **Mensajes Efímeros** desaparecen al cerrar la **Sala** o cuando el **Temporizador de Inactividad** llega a cero.

---

## 4. Usando PULSO Local / Túnel (Modo Normal)

1. Abre **PULSO Local / Túnel**. El panel explica el modelo de confianza del túnel antes de exponer nada a internet:
   - El túnel inverso es **opt-in**: no se expone nada hasta que pulses **Iniciar Instancia con Túnel**.
   - Si prefieres usar solo tu red local (Wi-Fi/LAN), pulsa **Iniciar solo local**.
2. Al activar el túnel Cloudflare, la **Instancia** genera una dirección `https://...trycloudflare.com` sin registro ni apertura de puertos en el router, y abre la **Sala** en tu navegador predeterminado.
3. **Transparencia para los Participantes:** tanto el **Anfitrión** como el **Invitado** ven un aviso visible dentro de la **Sala** indicando que Cloudflare observa metadatos de red e IPs para enrutar el tráfico, mientras los **Mensajes Efímeros** siguen cifrados de extremo a extremo en el navegador (la clave permanece en el fragmento `#` del enlace).
4. **Videollamada *best-effort*:** funciona automáticamente con STUN P2P cuando la red permite tráfico directo. Si un CGNAT simétrico o firewall bloquea el vídeo, los **Mensajes Efímeros** de texto continúan sin interrupción; cuando sea necesario, puedes configurar tu propio servidor TURN gratuito solo en RAM antes de iniciar la **Instancia**, como se detalla a continuación.

### ¿Por qué PULSO Local / Túnel no integra un servidor TURN público por defecto?

- **Coste y ancho de banda:** a diferencia de STUN (que solo ayuda a descubrir direcciones), un relay TURN reenvía todo el flujo continuo de audio y vídeo cuando falla el P2P directo, lo que hace inviable sostener un servidor público integrado para todo el tráfico.
- **Prevención contra abuso de *open-relay*:** cualquier credencial fija incluida en un binario público sería extraída rápidamente y explotada como *open-relay* por terceros ajenos a PULSO.
- **Política cero *phone-home*:** la aplicación de escritorio nunca consulta servidores centrales del proyecto para pedir credenciales ni envía telemetría. Cualquier TURN externo es elegido explícitamente por el **Anfitrión** y permanece únicamente en RAM durante la sesión.

### Opciones gratuitas de TURN recomendadas (cuotas y credenciales)

| Servicio / opción | Cuota gratuita habitual | Modelo de credencial admitido | Notas prácticas |
| :--- | :--- | :--- | :--- |
| **Cloudflare Realtime TURN** | **1.000 GB/mes** gratuitos | Credencial manual (`Usuario TURN` + `Credencial TURN`) **o** generación efímera bajo demanda en RAM (`TURN Key ID` + `API Token`) | Rellena automáticamente los endpoints Anycast de Cloudflare (`turn:turn.cloudflare.com:3478?transport=udp`, `turn:turn.cloudflare.com:3478?transport=tcp`, `turns:turn.cloudflare.com:5349?transport=tcp`). |
| **Metered / ExpressTURN** | Nivel gratuito mensual (p. ej., ~50 GB/mes según el plan) | Credenciales estáticas (`URLs TURN`, `Usuario TURN`, `Credencial TURN`) en RAM | Usa el preajuste **TURN genérico (Metered / ExpressTURN)** con las direcciones `turn:` / `turns:` de tu panel. |
| **`coturn` propio (VPS / Always Free)** | Limitado solo por el ancho de banda de tu VPS (p. ej., Oracle Cloud Always Free) | Secreto compartido (`TURN_SECRET`) con credenciales efímeras HMAC-SHA1 | Control total del relay; consulta cómo desplegarlo en la [Guía del Operador](./operator-server.md). |

### Paso a paso: configurar un preajuste TURN gratuito en RAM desde el panel

1. Antes de iniciar la **Instancia**, abre **Opciones avanzadas (TURN externo en RAM)** en **PULSO Local / Túnel**.
2. Selecciona una opción en **Preajuste TURN en RAM**:
   - **Cloudflare Realtime TURN (1.000 GB/mes):** los endpoints Anycast de Cloudflare se rellenan automáticamente. Elige el **Modo de credencial Cloudflare**:
     - `Usuario y credencial listos`: pega el `Usuario TURN` y la `Credencial TURN` generados en tu panel de Cloudflare.
     - `Generar bajo demanda (TURN Key ID + API Token)`: introduce tu `TURN Key ID` y `API Token` de Realtime TURN. En este modo, la aplicación solo consulta `rtc.live.cloudflare.com` bajo demanda al pulsar **Probar conectividad TURN** o al iniciar la **Instancia**, nunca en segundo plano.
   - **`coturn` propio (TURN_SECRET):** introduce tus `URLs TURN` (p. ej., `turn:turn.tudominio.com:3478?transport=udp,turns:turn.tudominio.com:5349?transport=tcp`) y tu secreto compartido `TURN_SECRET`.
   - **TURN genérico (Metered / ExpressTURN):** introduce las `URLs TURN`, `Usuario TURN` y `Credencial TURN` de tu servicio TURN gratuito.
3. **Estrictamente en RAM:** todas las URLs, credenciales, `TURN_SECRET`, `TURN Key ID` y `API Token` permanecen solo en memoria RAM (nunca se guardan en disco), se envían por `stdin` a la **Instancia** local, se cierran junto con la **Instancia** al pulsar **Cerrar y purgar rastro** y desaparecen por completo al cerrar la aplicación de escritorio.

### Probar la conectividad TURN antes de abrir la Sala

Antes de pulsar **Iniciar Instancia con Túnel** (o **Iniciar solo local**), haz clic en **Probar conectividad TURN** dentro de las opciones avanzadas. El panel realiza una prueba bajo demanda de asignación relay WebRTC (y en modo API de Cloudflare solicita antes una credencial efímera corta) y muestra uno de estos resultados:

- **Éxito (protocolo y latencia en `ms`):** confirma que se asignó un candidato relay vía `UDP`, `TCP` o `TLS` (p. ej., `UDP` o `TLS` en `X ms`). Ya puedes iniciar la **Instancia**.
- **URL TURN malformada:** comprueba que todas las direcciones usen el esquema válido `turn:` o `turns:` (sin espacios ni `turn://`).
- **Error de autenticación o credenciales Cloudflare inválidas:** revisa la `Credencial TURN`, el `TURN_SECRET` o el par `TURN Key ID` + `API Token`, y verifica que la clave no haya caducado ni sido revocada.
- **Tiempo agotado, bloqueo por firewall/NAT o error de red en la API:** los firewalls corporativos suelen bloquear el puerto `3478` en `UDP`. Añade un endpoint `turns:` con `TLS` sobre `TCP` en el puerto `5349` o `443` (como `turns:turn.cloudflare.com:5349?transport=tcp`) y comprueba tu conexión a internet.
- **WebRTC no disponible en el panel:** si el entorno visual no expone WebRTC en ese momento, el panel indica que no pudo probar la asignación relay allí (sin impedir el inicio de la **Instancia**).

### Qué significa el sello de transparencia TURN externo en la Sala

- **Visible para Anfitrión e Invitado:** siempre que la **Instancia** en **Modo Normal** opere con TURN externo configurado, la **Sala** muestra el sello **TURN externo** en la cabecera (con la etiqueta neutra `Cloudflare`, `Metered` o `ExpressTURN` cuando se detecta) y un aviso explicativo en la vista previa de la **Videollamada**.
- **Cifrado de extremo a extremo intacto:** el audio y vídeo de la **Videollamada** siguen cifrados de extremo a extremo entre **Anfitrión** e **Invitado**; el operador del relay TURN solo observa metadatos de red (direcciones IP, horarios, duración y volumen de paquetes), sin acceder al contenido ni exponer URLs completas, usuarios, credenciales, `TURN_SECRET` o `API Token` en la interfaz o registros.
- **Sin TURN configurado:** cuando la **Instancia** opera solo con STUN P2P predeterminado, el sello **TURN externo** no se muestra.
- **Modo Tor nunca usa STUN/TURN:** **PULSO Tor** (**Modo Tor**) admite únicamente **Mensajes Efímeros** de texto, nunca realiza **Videollamada**, nunca utiliza STUN ni TURN y jamás muestra este sello.

---

## 5. Bandeja del sistema y "Cerrar y purgar rastro"

- **Cerrar la ventana no cierra tu Sala:** mientras la **Instancia** esté activa, cerrar la ventana minimiza el panel a la **bandeja del sistema** (barra superior en macOS, área de notificación en Windows/Linux) para mantener tu **Sala** en línea.
- **Cómo detener y purgar todo:** abre el menú del icono en la bandeja (etiquetado como **Encerrar e purgar rastro** en el menú nativo v1) o haz clic en **Cerrar y purgar rastro** en la ventana del panel. Esto cierra las **Salas** activas, detiene el daemon Tor o el túnel y borra el directorio temporal creado en `os.tmpdir()`.

---

## 6. Política cero *phone-home* (sin comprobaciones en segundo plano)

Ninguna distribución de escritorio de PULSO realiza comprobaciones automáticas de actualización en segundo plano:

- **PULSO Local / Túnel:** incluye un botón manual opcional **Buscar actualizaciones** en el panel. Solo al pulsarlo realiza una única consulta bajo demanda y abre la página oficial de releases en tu navegador (sin descargas ni instalaciones automáticas).
- **PULSO Tor:** realiza **cero peticiones en clearnet**. El panel muestra la versión instalada y la versión de Tor integrada junto con el enlace oficial para consultarlo manualmente desde **Tor Browser** (o mediante espejos descritos en la [Guía de verificación y espejos](./verification-offline-bridges.md)).
