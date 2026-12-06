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

/*
 * Modified by Dimagi, Inc. on 2026-11-30 for CommCare Nova’s Postgres
 * device case reader. See scripts/java-pattern-runtime/MODIFICATIONS.md.
 */

import { type Kysely, sql } from "kysely";

/** The SQL reader sees the same binary64 as the device. This is the
 * integer arithmetic of openJdk17DoubleToString. Postgres numeric holds
 * the powers of two and five exactly, including subnormals. */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`CREATE OR REPLACE FUNCTION public.nova_device_decimal_text(value double precision)
    RETURNS text LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $$
    DECLARE
        raw bytea := float8send(value);
        negative boolean := get_byte(raw, 0) >= 128;
        sign_text text := case when negative then '-' else '' end;
        exponent_bits int := (get_byte(raw, 0) % 128) * 16 + get_byte(raw, 1) / 16;
        fraction bigint := get_byte(raw, 1) % 16;
        binary_exponent int;
        significant_bits int := 53;
        trailing_bits int := 0;
        tiny int;
        ignored int := 0;
        integer_value numeric;
        decimal_exponent int;
        normalized double precision;
        num_five int; num_two int; den_five int; den_two int; margin_two int; common_two int;
        num numeric; den numeric; margin numeric; ten_den numeric; digit int; low boolean; high boolean;
        digits text := '';
    BEGIN
        FOR i IN 2..7 LOOP fraction := fraction * 256 + get_byte(raw, i); END LOOP;
        IF exponent_bits = 2047 THEN
            RETURN case when fraction = 0 then sign_text || 'Infinity' else 'NaN' end;
        END IF;
        IF exponent_bits = 0 AND fraction = 0 THEN RETURN sign_text || '0.0'; END IF;
        IF exponent_bits = 0 THEN
            exponent_bits := 1;
            WHILE fraction < (1::bigint << 52) LOOP
                fraction := fraction << 1;
                significant_bits := significant_bits - 1;
                exponent_bits := exponent_bits - 1;
            END LOOP;
        ELSE
            fraction := fraction + (1::bigint << 52);
        END IF;
        binary_exponent := exponent_bits - 1023;
        normalized := fraction::double precision / 4503599627370496::double precision;
        WHILE ((fraction >> trailing_bits) & 1) = 0 LOOP trailing_bits := trailing_bits + 1; END LOOP;
        tiny := greatest(0, 52 - trailing_bits - binary_exponent);
        IF binary_exponent BETWEEN -21 AND 62 AND tiny = 0 THEN
            integer_value := div(fraction * trunc(power(2::numeric, greatest(binary_exponent - 52, 0))),
                                 trunc(power(2::numeric, greatest(52 - binary_exponent, 0))));
            IF binary_exponent > significant_bits THEN
                ignored := length((1::bigint << (binary_exponent - significant_bits - 1))::text) - 1;
                integer_value := round(integer_value, -ignored);
            END IF;
            digits := trunc(integer_value)::text;
            decimal_exponent := length(digits);
            digits := rtrim(digits, '0');
        ELSE
            decimal_exponent := floor((normalized - 1.5::double precision) * 0.289529654::double precision
                                  + 0.176091259::double precision + binary_exponent * 0.301029995663981::double precision);
            num_five := greatest(0, -decimal_exponent);
            num_two := num_five + tiny + binary_exponent;
            den_five := greatest(0, decimal_exponent);
            den_two := den_five + tiny;
            margin_two := num_two - significant_bits;
            fraction := fraction >> trailing_bits;
            num_two := num_two - (52 - trailing_bits);
            common_two := least(num_two, den_two);
            num_two := num_two - common_two;
            den_two := den_two - common_two;
            margin_two := margin_two - common_two;
            IF trailing_bits = 52 THEN margin_two := margin_two - 1; END IF;
            IF margin_two < 0 THEN
                num_two := num_two - margin_two;
                den_two := den_two - margin_two;
                margin_two := 0;
            END IF;
            num := fraction * trunc(power(5::numeric, num_five)) * trunc(power(2::numeric, num_two));
            den := trunc(power(5::numeric, den_five)) * trunc(power(2::numeric, den_two));
            margin := trunc(power(5::numeric, num_five+1)) * trunc(power(2::numeric, margin_two+1));
            ten_den := 10 * den;
            digit := div(num, den);
            num := 10 * mod(num, den);
            low := num < margin;
            high := num + margin > ten_den;
            IF digit = 0 AND NOT high THEN decimal_exponent := decimal_exponent - 1;
            ELSE digits := digit::text; END IF;
            IF decimal_exponent < -3 OR decimal_exponent >= 8 THEN low := false; high := false; END IF;
            WHILE NOT low AND NOT high LOOP
                digit := div(num, den);
                num := 10 * mod(num, den);
                margin := margin * 10;
                low := num < margin;
                high := num + margin > ten_den;
                digits := digits || digit;
            END LOOP;
            IF high AND (NOT low OR 2*num > ten_den OR (2*num = ten_den AND mod(digit, 2) = 1)) THEN
                IF rtrim(digits,'9') = '' THEN
                    digits := '1' || repeat('0', length(digits)-1);
                    decimal_exponent := decimal_exponent + 1;
                ELSE
                    digits := (digits::numeric + 1)::text;
                END IF;
            END IF;
            decimal_exponent := decimal_exponent + 1;
        END IF;
        IF decimal_exponent BETWEEN 1 AND 7 THEN
            RETURN sign_text || rpad(left(digits, decimal_exponent), decimal_exponent, '0') || '.'
                || coalesce(nullif(substr(digits, decimal_exponent+1), ''), '0');
        ELSIF decimal_exponent BETWEEN -2 AND 0 THEN
            RETURN sign_text || '0.' || repeat('0', -decimal_exponent) || digits;
        END IF;
        RETURN sign_text || left(digits,1) || '.' || coalesce(nullif(substr(digits,2), ''),'0') || 'E' || (decimal_exponent-1);
    END $$`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`DROP FUNCTION public.nova_device_decimal_text(double precision)`.execute(
		db,
	);
}
