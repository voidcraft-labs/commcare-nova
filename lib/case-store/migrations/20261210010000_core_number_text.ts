/*
 * Copyright (c) 1996, 2016, Oracle and/or its affiliates. All rights reserved.
 * DO NOT ALTER OR REMOVE COPYRIGHT NOTICES OR THIS FILE HEADER.
 *
 * This code is free software; you can redistribute it and/or modify it
 * under the terms of the GNU General Public License version 2 only, as
 * published by the Free Software Foundation.  Oracle designates this
 * particular file as subject to the "Classpath" exception as provided
 * by Oracle in the LICENSE file that accompanied this code.
 *
 * This code is distributed in the hope that it will be useful, but WITHOUT
 * ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or
 * FITNESS FOR A PARTICULAR PURPOSE.  See the GNU General Public License
 * version 2 for more details (a copy is included in the LICENSE file that
 * accompanied this code).
 *
 * You should have received a copy of the GNU General Public License version
 * 2 along with this work; if not, write to the Free Software Foundation,
 * Inc., 51 Franklin St, Fifth Floor, Boston, MA 02110-1301 USA.
 *
 * Please contact Oracle, 500 Oracle Parkway, Redwood Shores, CA 94065 USA
 * or visit www.oracle.com if you need additional information or have any
 * questions.
 */

// Modified by Dimagi, Inc. on 2026-11-30. Adapted for PostgreSQL from Nova's OpenJDK 17 FloatingDecimal conversion.
// The browser counterpart is lib/domain/expression/openJdk17DoubleString.ts.
import { type Kysely, sql } from "kysely";

/** Translate the same IEEE-754 bits into the decimal text a worker reads. */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`CREATE FUNCTION public.nova_java_double_text(value float8) RETURNS text
	LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $fn$
	DECLARE
		bits bit(64) := ('x' || encode(float8send(value), 'hex'))::bit(64);
		sign_text text := CASE WHEN get_bit(bits, 0) = 1 THEN '-' ELSE '' END;
		exponent_two integer := substring(bits FROM 2 FOR 11)::integer;
		fraction bigint := substring(bits FROM 13 FOR 52)::bigint;
		significant_bits integer := 53;
		fraction_bits integer := 53;
		exponent_ten integer;
		tiny_bits integer;
		b_two integer;
		s_two integer;
		m_two integer;
		b_five integer;
		s_five integer;
		common_two integer;
		numerator numeric;
		denominator numeric;
		margin_value numeric;
		low boolean;
		high boolean;
		digit integer;
		digits text := '';
		extra_digits integer := 0;
		integer_value bigint;
		scale_value bigint;
	BEGIN
		IF exponent_two = 2047 THEN
			RETURN CASE WHEN fraction = 0 THEN sign_text || 'Infinity' ELSE 'NaN' END;
		END IF;
		IF exponent_two = 0 THEN
			IF fraction = 0 THEN RETURN sign_text || '0.0'; END IF;
			exponent_two := 1;
			WHILE fraction < 4503599627370496 LOOP
				fraction := fraction << 1;
				exponent_two := exponent_two - 1;
				significant_bits := significant_bits - 1;
			END LOOP;
		ELSE
			fraction := fraction | 4503599627370496;
		END IF;
		exponent_two := exponent_two - 1023;
		exponent_ten := floor((fraction::float8 / 4503599627370496 - 1.5::float8)
			* 0.289529654::float8 + 0.176091259::float8 + exponent_two * 0.301029995663981::float8);
		WHILE (fraction & 1) = 0 LOOP
			fraction := fraction >> 1;
			fraction_bits := fraction_bits - 1;
		END LOOP;
		tiny_bits := greatest(0, fraction_bits - exponent_two - 1);
		IF exponent_two BETWEEN -21 AND 62 AND tiny_bits = 0 THEN
			integer_value := fraction << (exponent_two - fraction_bits + 1);
			IF exponent_two > significant_bits THEN
				extra_digits := length((1::bigint << (exponent_two - significant_bits - 1))::text) - 1;
			END IF;
			scale_value := power(10::numeric, extra_digits)::bigint;
			digits := ((integer_value / scale_value) +
				((integer_value % scale_value) * 2 >= scale_value)::integer)::text;
			exponent_ten := length(digits) + extra_digits - 1;
			digits := rtrim(digits, '0');
		ELSE
			-- Exact integer numerator, denominator and half-ULP bounds. PostgreSQL
			-- numeric div and mod keep the stopping test exact for subnormals too.
			b_five := greatest(0, -exponent_ten);
			s_five := greatest(0, exponent_ten);
			b_two := b_five + tiny_bits + exponent_two;
			m_two := b_two - significant_bits;
			s_two := s_five + tiny_bits;
			b_two := b_two - (fraction_bits - 1);
			common_two := least(b_two, s_two);
			b_two := b_two - common_two;
			s_two := s_two - common_two;
			m_two := m_two - common_two - (fraction_bits = 1)::integer;
			IF m_two < 0 THEN
				b_two := b_two - m_two;
				s_two := s_two - m_two;
				m_two := 0;
			END IF;
			numerator := fraction * trunc(power(5::numeric, b_five)) * trunc(power(2::numeric, b_two));
			denominator := trunc(power(5::numeric, s_five)) * trunc(power(2::numeric, s_two));
			margin_value := trunc(power(5::numeric, b_five + 1)) * trunc(power(2::numeric, m_two + 1));
			digit := div(numerator, denominator);
			numerator := 10 * mod(numerator, denominator);
			low := numerator < margin_value;
			high := numerator + margin_value > 10 * denominator;
			IF digit = 0 AND NOT high THEN exponent_ten := exponent_ten - 1;
			ELSE digits := digit::text; END IF;
			IF exponent_ten < -3 OR exponent_ten >= 8 THEN low := false; high := false; END IF;
			WHILE NOT low AND NOT high LOOP
				digit := div(numerator, denominator);
				numerator := 10 * mod(numerator, denominator);
				margin_value := margin_value * 10;
				low := numerator < margin_value;
				high := numerator + margin_value > 10 * denominator;
				digits := digits || digit::text;
			END LOOP;
			IF high AND (NOT low OR 2 * numerator > 10 * denominator
				OR (2 * numerator = 10 * denominator AND digit % 2 = 1)) THEN
				IF rtrim(digits, '9') = '' THEN
					exponent_ten := exponent_ten + 1;
					digits := rpad('1', length(digits), '0');
				ELSE digits := (digits::numeric + 1)::text; END IF;
			END IF;
		END IF;
		IF exponent_ten BETWEEN 0 AND 6 THEN
			RETURN sign_text || rpad(left(digits, exponent_ten + 1), exponent_ten + 1, '0') || '.'
				|| coalesce(nullif(substr(digits, exponent_ten + 2), ''), '0');
		ELSIF exponent_ten BETWEEN -3 AND -1 THEN
			RETURN sign_text || '0.' || repeat('0', -exponent_ten - 1) || digits;
		END IF;
		RETURN sign_text || left(digits, 1) || '.' || coalesce(nullif(substr(digits, 2), ''), '0') || 'E' || exponent_ten;
	END $fn$`.execute(db);
	// The untyped destination bind recalculates a number through JavaRosa's
	// IntegerData/LongData/DecimalData before it becomes a case property.
	await sql`CREATE FUNCTION public.nova_case_number_text(value float8) RETURNS text
	LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $fn$
		SELECT CASE WHEN value NOT IN ('Infinity'::float8, '-Infinity'::float8, 'NaN'::float8)
			AND abs(value - integral::float8) < 1e-9 THEN integral::text
			ELSE public.nova_java_double_text(value) END
		FROM (SELECT CASE WHEN value >= '9223372036854775808'::float8 THEN '9223372036854775807'::bigint
			WHEN value <= '-9223372036854775808'::float8 THEN '-9223372036854775808'::bigint
			ELSE trunc(value)::bigint END AS integral) AS java_long
	$fn$`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`DROP FUNCTION public.nova_case_number_text(float8)`.execute(db);
	await sql`DROP FUNCTION public.nova_java_double_text(float8)`.execute(db);
}
