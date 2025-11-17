// ==============================================
// SERVIDOR DE RESERVAS DE CUBÍCULOS - BIBLIOTECA V4
// - Verificación por código (Outlook)
// - Validación de fecha (no permite días pasadas)
// - Validación de traslape de horarios
// - Endpoint de disponibilidad por fecha
// - Generación de token único para QR
// ==============================================

require('dotenv').config();
const express = require('express');
const mysql = require('mysql2');
const cors = require('cors');
const nodemailer = require('nodemailer');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = 3000;

// ---------- MIDDLEWARE ----------
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ---------- CONEXIÓN MYSQL ----------
const db = mysql.createPool({
  host: 'localhost',
  user: 'root',
  password: '',
  database: 'biblioteca'
}).promise();

// ---------- ALMACÉN DE CÓDIGOS EN MEMORIA ----------
const codigos = {};

// ---------- CONFIGURAR NODEMAILER (OUTLOOK/HOTMAIL) ----------
const transporter = nodemailer.createTransport({
  service: 'hotmail',
  auth: {
    user: process.env.CORREO_ORIGEN,
    pass: process.env.CORREO_PASS
  }
});

// ---------- FUNCIONES AUXILIARES ----------
function generarCodigo() {
  return Math.floor(100000 + Math.random() * 900000).toString();
}

// Devuelve un objeto Date sin horas (solo fecha)
function soloFecha(d) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

// ---------- ENDPOINT: DISPONIBILIDAD POR FECHA ----------
// GET /api/disponibilidad?fecha=YYYY-MM-DD
app.get('/api/disponibilidad', async (req, res) => {
  try {
    const { fecha } = req.query;
    if (!fecha) {
      return res.status(400).json({ mensaje: 'Falta la fecha.' });
    }

    const [rows] = await db.query(
      'SELECT cubiculo, hora_inicio, hora_fin FROM reservas WHERE fecha = ? ORDER BY cubiculo, hora_inicio',
      [fecha]
    );

    return res.json(rows);
  } catch (err) {
    console.error('Error en /api/disponibilidad:', err);
    return res.status(500).json({ mensaje: 'Error al obtener la disponibilidad.' });
  }
});

// ---------- ENDPOINT: ENVIAR CÓDIGO ----------
// POST /api/enviar-codigo { nombre, correo }
app.post('/api/enviar-codigo', async (req, res) => {
  try {
    const { nombre, correo } = req.body;

    if (!nombre || !correo) {
      return res.status(400).json({ mensaje: 'Faltan nombre o correo.' });
    }

    const codigo = generarCodigo();
    const ahora = Date.now();
    const diezMin = 10 * 60 * 1000;

    codigos[correo] = {
      codigo,
      expira: ahora + diezMin
    };

    // Crear usuario si no existe
    const [rows] = await db.query(
      'SELECT id FROM usuarios WHERE correo = ?',
      [correo]
    );

    if (rows.length === 0) {
      await db.query(
        'INSERT INTO usuarios (nombre, correo) VALUES (?, ?)',
        [nombre, correo]
      );
    }

    // Enviar correo
    const mailOptions = {
      from: process.env.CORREO_ORIGEN,
      to: correo,
      subject: 'Código de verificación - Reservas Biblioteca',
      text: `
¡Hola ${nombre}! 👋

Gracias por utilizar el sistema de reservas de cubículos de la Biblioteca.

Tu código de verificación es:

👉 CÓDIGO: ${codigo}

Este código es válido por 10 minutos. Úsalo para confirmar tu reservación.

Si tú no solicitaste este código, puedes ignorar este mensaje.

Atentamente,
Biblioteca – Instituto Tecnológico de Puebla
`
    };

    await transporter.sendMail(mailOptions);

    return res.json({
      mensaje: 'Código enviado correctamente al correo.',
      ok: true
    });
  } catch (error) {
    console.error('Error en /api/enviar-codigo:', error);
    return res.status(500).json({ mensaje: 'Error interno al enviar el código.' });
  }
});

// ---------- ENDPOINT: VALIDAR CÓDIGO Y RESERVAR ----------
// POST /api/validar-y-reservar
// { correo, codigo, fecha, hora_inicio, hora_fin, cubiculo }
app.post('/api/validar-y-reservar', async (req, res) => {
  try {
    const { correo, codigo, fecha, hora_inicio, hora_fin, cubiculo } = req.body;

    if (!correo || !codigo || !fecha || !hora_inicio || !hora_fin || !cubiculo) {
      return res.status(400).json({ mensaje: 'Faltan datos para la reserva.' });
    }

    // ---- Validar fecha (no permitir pasado) ----
    const hoy = soloFecha(new Date());
    const partes = fecha.split('-'); // YYYY-MM-DD
    const fechaElegida = new Date(parseInt(partes[0]), parseInt(partes[1]) - 1, parseInt(partes[2]));
    if (soloFecha(fechaElegida) < hoy) {
      return res.status(400).json({ mensaje: 'No puedes reservar en una fecha pasada.' });
    }

    // Validar que hora_inicio < hora_fin
    if (hora_inicio >= hora_fin) {
      return res.status(400).json({ mensaje: 'La hora de inicio debe ser menor que la hora de fin.' });
    }

    // ---- Validar código -------
    const registro = codigos[correo];

    if (!registro) {
      return res.status(400).json({ mensaje: 'No se ha generado un código para este correo.' });
    }

    if (Date.now() > registro.expira) {
      delete codigos[correo];
      return res.status(400).json({ mensaje: 'El código ha expirado, solicita uno nuevo.' });
    }

    if (registro.codigo !== codigo) {
      return res.status(400).json({ mensaje: 'Código incorrecto.' });
    }

    // ---- Validar disponibilidad del cubículo (evitar traslapes) ----
    // Existe conflicto si NO se cumple (fin_existente <= inicio_nuevo OR inicio_existente >= fin_nuevo)
    const [conflictos] = await db.query(
      `SELECT * FROM reservas
       WHERE fecha = ?
         AND cubiculo = ?
         AND NOT (hora_fin <= ? OR hora_inicio >= ?)`,
      [fecha, cubiculo, hora_inicio, hora_fin]
    );

    if (conflictos.length > 0) {
      return res.status(400).json({
        mensaje: 'El cubículo ya está ocupado en ese horario. Revisa la disponibilidad e intenta con otro horario o cubículo.'
      });
    }

    // ---- Obtener usuario ----
    const [rowsUsuario] = await db.query(
      'SELECT id, nombre FROM usuarios WHERE correo = ?',
      [correo]
    );

    if (rowsUsuario.length === 0) {
      return res.status(400).json({ mensaje: 'Usuario no encontrado. Vuelve a enviar el código.' });
    }

    const usuarioId = rowsUsuario[0].id;
    const nombreUsuario = rowsUsuario[0].nombre;

    // ---- Generar token único para QR ----
    const tokenQR = crypto.randomBytes(16).toString('hex');

    // ---- Insertar reserva ----
    const [resultado] = await db.query(
      'INSERT INTO reservas (usuario_id, fecha, hora_inicio, hora_fin, cubiculo, token_qr) VALUES (?, ?, ?, ?, ?, ?)',
      [usuarioId, fecha, hora_inicio, hora_fin, cubiculo, tokenQR]
    );

    const idReserva = resultado.insertId;

    // Consumimos el código
    delete codigos[correo];

    return res.json({
      mensaje: 'Reserva registrada correctamente.',
      ok: true,
      tokenQR,
      idReserva,
      cubiculo,
      fecha,
      hora_inicio,
      hora_fin,
      nombre: nombreUsuario
    });
  } catch (error) {
    console.error('Error en /api/validar-y-reservar:', error);
    return res.status(500).json({ mensaje: 'Error interno al registrar la reserva.' });
  }
});

// ---------- INICIAR SERVIDOR ----------
app.listen(PORT, () => {
  console.log(`Servidor corriendo en http://localhost:${PORT}`);
});
