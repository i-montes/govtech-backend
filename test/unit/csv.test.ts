import { describe, expect, it } from 'vitest'
import { CsvError, csvAFilas, parsearCsv } from '../../src/lib/csv.ts'

describe('parsearCsv (RFC 4180)', () => {
  it('separa campos y registros con LF y CRLF', () => {
    expect(parsearCsv('a,b\n1,2\n')).toEqual([['a', 'b'], ['1', '2']])
    expect(parsearCsv('a,b\r\n1,2\r\n3,4')).toEqual([['a', 'b'], ['1', '2'], ['3', '4']])
  })
  it('respeta comillas, comas y saltos de línea dentro de un campo', () => {
    expect(parsearCsv('a,b\n"x, y","l1\nl2"\n')).toEqual([['a', 'b'], ['x, y', 'l1\nl2']])
    expect(parsearCsv('a\n"l1\r\nl2"')).toEqual([['a'], ['l1\r\nl2']])
  })
  it('convierte "" dentro de comillas en una comilla', () => {
    expect(parsearCsv('a\n"dijo ""hola"""\n')).toEqual([['a'], ['dijo "hola"']])
  })
  it('conserva campos vacíos', () => {
    expect(parsearCsv('a,b,c\n,,\n"",x,')).toEqual([['a', 'b', 'c'], ['', '', ''], ['', 'x', '']])
  })
  it('quita el BOM inicial', () => {
    expect(parsearCsv('﻿a,b\n1,2')).toEqual([['a', 'b'], ['1', '2']])
  })
  it('falla con comillas sin cerrar o texto tras la comilla de cierre', () => {
    expect(() => parsearCsv('a\n"abierta')).toThrow(CsvError)
    expect(() => parsearCsv('a\n"x"y')).toThrow(CsvError)
  })
  it('texto vacío es cero registros', () => {
    expect(parsearCsv('')).toEqual([])
  })
})

describe('csvAFilas', () => {
  it('usa la primera fila como encabezado', () => {
    const r = csvAFilas('id,nombre\n1,Uno\n2,"Dos, SAS"\n')
    expect(r.filas).toEqual([{ id: '1', nombre: 'Uno' }, { id: '2', nombre: 'Dos, SAS' }])
    expect(r.errores).toEqual([])
  })
  it('una fila con otro número de columnas es un error con su número de fila (1 = primera de datos)', () => {
    const r = csvAFilas('id,nombre\n1,Uno\n2\n3,Tres')
    expect(r.filas).toEqual([{ id: '1', nombre: 'Uno' }, null, { id: '3', nombre: 'Tres' }])
    expect(r.errores).toEqual([{ fila: 2, mensaje: 'La fila tiene 1 columnas y el encabezado 2.' }])
  })
  it('rechaza encabezados vacíos o repetidos', () => {
    expect(() => csvAFilas('id,id\n1,2')).toThrow(CsvError)
    expect(() => csvAFilas('id,\n1,2')).toThrow(CsvError)
    expect(() => csvAFilas('')).toThrow(CsvError)
  })
  it('recorta espacios del encabezado', () => {
    expect(csvAFilas(' id , nombre \n1,Uno').filas).toEqual([{ id: '1', nombre: 'Uno' }])
  })
})
