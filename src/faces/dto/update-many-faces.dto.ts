import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
} from 'class-validator';

/** Name (and confirm) or ignore many faces at once: a whole "¿Quién es?" group. */
export class UpdateManyFacesDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(5000)
  @IsUUID('all', { each: true })
  ids!: string[];

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(50)
  personName?: string;

  @IsOptional()
  @IsBoolean()
  ignored?: boolean;
}
